"""Run with the installed Dream interpreter: python -I test_evolve.py."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("evolve.py").resolve()
SKILL = "---\nname: preview\ndescription: Diagnose a local preview\n---\n\nCheck the service first.\n"
REFERENCE = "Keep this supporting text unchanged.\r\n"


def package(ident="v1", text=SKILL):
    return dict(id=ident, name="preview", files={"SKILL.md": text, "references/usage.md": REFERENCE})


def turn():
    return dict(id="turn", learn=True, evidence=[
        dict(id="user", source="user", text="诊断本地服务"),
        dict(id="private", source="user", text="Do not send me", profileOnly=True),
        dict(id="tool", source="tool", text="The comparison produced a usable result."),
    ])


def task(ident, role, checks=None):
    return dict(id=ident, groupId=ident, role=role, input=dict(request="Diagnose the preview", context="Match the environment"),
                checks=checks or [dict(id="result", criterion="The answer is the observed result.", evidenceIds=["tool"],
                                      required=True, assertion=dict(field="answer", op="equals", value="correct"))])


def arm(ident, *packages):
    return dict(id=ident, packages=packages)


class EvolutionTest(unittest.TestCase):
    def run_step(self, step, data, responder=None, ok=True):
        requests, result = [], None
        with tempfile.TemporaryDirectory(prefix="dream-evolve-test-") as directory, tempfile.TemporaryFile() as errors:
            with subprocess.Popen([sys.executable, "-I", str(SCRIPT), step], cwd=directory,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors,
                                  text=True, encoding="utf-8") as child:
                def send(frame):
                    child.stdin.write(json.dumps(frame, ensure_ascii=False) + "\n")
                    child.stdin.flush()

                send(dict(input=data))
                try:
                    for raw in child.stdout:
                        frame = json.loads(raw)
                        if frame["type"] == "result":
                            self.assertIsNone(result)
                            result = frame["value"]
                        else:
                            self.assertIsNone(result)
                            self.assertEqual(frame["type"], "model")
                            self.assertIsNotNone(responder, frame)
                            requests.append(frame)
                            value, model = responder(frame)
                            send(dict(type="reply", id=frame["id"], value=value, model=model, tokens=12))
                finally:
                    child.stdin.close()
                    # A test assertion in the fake bridge must not strand the child.
                    if sys.exc_info()[0] is not None:
                        child.kill()
                status = child.wait(timeout=20)
            errors.seek(0)
            diagnostic = errors.read().decode("utf-8", errors="replace")
        if ok:
            self.assertEqual(status, 0, diagnostic)
            self.assertIsNotNone(result, diagnostic)
        else:
            self.assertNotEqual(status, 0, diagnostic)
            self.assertIsNone(result, diagnostic)
        return result, requests

    def test_draft_noop_keeps_feedback_and_filters_profile(self):
        def respond(frame):
            self.assertIn("诊断本地服务", str(frame["input"]))
            self.assertNotIn("Do not send me", str(frame))
            return dict(feedback="Existing procedure still applies", drafts=[]), "test/model"

        result, _ = self.run_step("draft", dict(turn=turn(), current=[package()]), respond)
        self.assertEqual(result["feedback"], "Existing procedure still applies")
        self.assertEqual(result["drafts"], [])
        self.assertEqual(result["calls"][0]["model"], "test/model")

    def test_draft_patch_preserves_unmentioned_file(self):
        def respond(_frame):
            return dict(feedback="Reusable correction", drafts=[dict(
                name="preview", parentIds=["v1"], evidenceIds=["tool"], reason="check binding",
                focus="", writes=[dict(path="SKILL.md", text=SKILL + "Check the binding.\n")], removes=[])]), "test/model"

        result, _ = self.run_step("draft", dict(turn=turn(), current=[package()]), respond)
        draft, = result["drafts"]
        self.assertEqual(draft["parentIds"], ["v1"])
        self.assertEqual(draft["evidenceIds"], ["tool"])
        self.assertEqual(draft["files"], {"SKILL.md": SKILL + "Check the binding.\n", "references/usage.md": REFERENCE})

    def test_prepare_rejects_predecision_holdout_and_separates_checks(self):
        group = dict(id="g", role="holdout", turns=[turn()])
        self.run_step("prepare", dict(groups=[group]), ok=False)

        def respond(frame):
            self.assertNotIn("Do not send me", str(frame))
            return dict(task=dict(input=task("g", "selection")["input"],
                                  checks=task("g", "selection")["checks"])), "test/model"

        result, _ = self.run_step("prepare", dict(groups=[dict(group, role="selection")]), respond)
        prepared, = result["tasks"]
        self.assertEqual(prepared["groupId"], "g")
        self.assertEqual(prepared["checks"][0]["assertion"]["value"], "correct")
        self.assertNotIn("correct", str(prepared["input"]))

    def test_evaluation_blinds_and_reverses_review_after_assertions(self):
        checks = task("example", "selection")["checks"] + [
            dict(id="quality", criterion="Principle safe for adjacent environments.", evidenceIds=["user"], required=True),
            dict(id="ran", criterion="Host actually ran a script.", evidenceIds=["tool"], required=True, method="execution"),
        ]
        reviews = []

        def respond(frame):
            data = frame["input"]
            if "responses" not in data:
                self.assertNotIn("checks", data)
                self.assertNotIn("The answer is the observed result.", str(data))
                self.assertNotIn("v1", str(data))
                return dict(answer="correct" if "packages" in data else "incorrect", artifacts={}), "test/model"
            self.assertEqual([c["id"] for c in data["checks"]], ["quality"])
            self.assertNotIn("preview\ndescription:", str(data))
            reviews.append([row["id"] for row in data["responses"]])
            # One response is disputed; the other passes in both orders.
            return dict(verdicts=[{"response": r["id"], "check": "quality",
                                   "pass": r["output"]["answer"] == "correct" or len(reviews) == 1}
                                  for r in data["responses"]]), "test/model"

        result, _ = self.run_step("evaluate", dict(seed=9, tasks=[task("example", "selection", checks)],
                                                   arms=[arm("empty"), arm("current", package())]), respond)
        self.assertEqual(len(reviews), 2)
        self.assertEqual(reviews[0], reviews[1][::-1])
        empty, current = result["outcomes"]
        self.assertEqual(empty["items"], dict(result=False, quality=None, ran=None))
        self.assertEqual(empty["disagreements"], ["quality"])
        self.assertEqual(current["items"], dict(result=True, quality=True, ran=None))
        self.assertEqual(current["materials"]["packages"], ["v1"])

    def test_holdout_marks_real_model_difference_unavailable(self):
        def respond(frame):
            return dict(answer="correct", artifacts={}), "test/b" if "packages" in frame["input"] else "test/a"

        result, _ = self.run_step("holdout", dict(tasks=[task("sealed", "holdout")],
                                                arms=[arm("empty"), arm("selected", package())]), respond)
        self.assertEqual([row["items"] for row in result["outcomes"]], [{"result": None}] * 2)
        self.assertEqual([row["observedItems"] for row in result["outcomes"]], [{"result": True}] * 2)
        self.assertEqual([row["model"] for row in result["outcomes"]], ["test/a", "test/b"])

    def test_holdout_opens_sealed_groups_only_at_holdout_step(self):
        group = dict(id="later", role="holdout", turns=[turn()])
        self.run_step("evaluate", dict(tasks=[task("later", "holdout")], arms=[arm("empty")]), ok=False)
        phases = []

        def respond(frame):
            if "material" in frame["input"]:
                phases.append("construct")
                self.assertIn("诊断本地服务", str(frame["input"]))
                sealed = task("later", "holdout")
                return dict(task=dict(input=sealed["input"], checks=sealed["checks"])), "test/model"
            phases.append("execute")
            self.assertNotIn("诊断本地服务", str(frame["input"]))
            self.assertNotIn("correct", str(frame["input"]))
            self.assertNotIn("checks", frame["input"])
            return dict(answer="correct", artifacts={}), "test/model"

        result, _ = self.run_step("holdout", dict(groups=[group], arms=[arm("selected", package())]), respond)
        self.assertEqual(phases, ["construct", "execute"])
        row, = result["outcomes"]
        self.assertEqual(row["taskId"], "later")
        self.assertEqual(row["items"], {"result": True})

    def test_search_runs_gepa_only_for_observed_gap_and_keeps_lineage(self):
        base = arm("current", package())
        draft = arm("draft", package("initial", SKILL + "First draft.\n"))
        payload = dict(baseline=base, draft=draft, tasks=[task("search", "search"), task("validation", "validation")],
                       maxCalls=12, focus="check the binding", seed=8)
        observed = []

        def respond(frame):
            data = frame["input"]
            if "training" in data:
                observed.append(data["training"])
                return dict(reason="Check the binding before working around it", changes=[dict(
                    name="preview", writes=[dict(path="SKILL.md", text=SKILL + "Verify the binding.\n")],
                    removes=[])]), "test/model"
            files = data["packages"][0]["files"]
            self.assertNotIn("checks", data)
            return dict(answer="correct" if "Verify the binding" in files["SKILL.md"] else "other", artifacts={}), "test/model"

        result, frames = self.run_step("search", payload, respond)
        self.assertTrue(observed)
        self.assertGreater(result["searchMetrics"]["metricCalls"], 0)
        self.assertLessEqual(len(frames), payload["maxCalls"])
        variant, = result["variants"]
        self.assertEqual(variant["parentIds"], ["draft"])
        self.assertEqual(variant["subscores"], {"validation": 1.0})
        self.assertEqual(variant["packages"][0]["files"]["references/usage.md"], REFERENCE)

        def sufficient(frame):
            self.assertNotIn("training", frame["input"])
            return dict(answer="correct", artifacts={}), "test/model"

        result, _ = self.run_step("search", payload, sufficient)
        self.assertEqual(result["attempts"], [])
        self.assertIsNone(result["searchMetrics"])
        self.assertEqual(result["initial"][0]["items"], {"result": True})


if __name__ == "__main__":
    unittest.main(verbosity=2)
