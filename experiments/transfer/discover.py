# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["dspy==3.5.1", "gepa==0.1.4"]
# ///
"""Domain discovery and independent artifact challenges, without a fixed skill or action menu."""
from concurrent.futures import ThreadPoolExecutor
from pydantic import BaseModel
import dspy
from prepare import ROOT,configure,dump,sha,load,save

LIB = ROOT/'library'


class Bundle(BaseModel):
    name: str
    description: str
    body: str
    resources: dict[str,str]


class Discovery(dspy.Signature):
    """From this chronological fragment, identify the actual reusable technical craft(s) worth retaining. Compare the entire inherited library. Decide autonomously: create, improve an applicable existing skill, do both for separate jobs, or propose nothing if no reusable domain knowledge. Use an existing ID for a substantive extension of the same capability. Distinct skills should have distinct trigger situations and useful artifacts, not variations on generic planning, collaboration, scope control or status reporting. Do not assume prior assistant statements prove success. Do not encode names, projects, specific paths or personal details. For each target propose a complete portable Agent Skill package: choose its own lowercase hyphenated English name, concise bilingual Chinese and English trigger description, English procedural Markdown body without front matter, one or more complementary usable English files under references/ or assets/ (worked example, concrete job-specific template, decision table or checklist). Link each file by relative Markdown path in the body with when to consult it. Under 300 words per skill. Never put filenames in the identity. Give a brief reason for each decision. Also state the exact neutral problem space in one sentence, not the solution or grading criteria."""
    current_library: list[dict] = dspy.InputField()
    fragment: list[dict] = dspy.InputField()
    reason: str = dspy.OutputField()
    capability: str = dspy.OutputField()
    proposals: list[Bundle] = dspy.OutputField()


class Challenge(BaseModel):
    request: str
    criteria: list[str]


class Cases(dspy.Signature):
    """Create two independent, difficult, realistic hands-on assignments in the supplied capability. They must require producing small domain-specific work products from concrete data, NOT plans, lists of choices or test log interpretation. Use a novel setting, technology, scale or constraint; never mention the experiment, its skills, original projects or archive. Each question should supply enough facts and terse raw inputs (numbers, data, interfaces, conflicting requirements, examples) to do real work in about 125 words, such as a corrected artifact fragment, calculated deltas or exact configuration. A subject expert should outperform generic advice. Derive exactly FIVE binary, concrete, individually checkable grading facts per assignment from its inputs. Include correct values/relationships, a consequence of changing assumptions and scope limits where relevant. Accept equivalent methods. Keep the answer key out of the request; avoid format trivia. English. Follow the separate mandate for each assignment."""
    field: str = dspy.InputField()
    mandates: list[str] = dspy.InputField()
    tasks: list[Challenge] = dspy.OutputField()


class Regression(dspy.Signature):
    """Produce one realistic neighboring task with a concrete artifact to return, which tests a prior capability or a scope boundary. Use the inherited library descriptions if relevant; otherwise choose a simpler related task that a generalist can do. No choices, plans, model evaluation talk or test logs. Include all necessary input data; answer feasible in 100 words. Give FIVE independently checkable binary acceptance facts in a hidden key including exact expected details. English."""
    existing: list[str] = dspy.InputField()
    boundary: str = dspy.InputField()
    task: Challenge = dspy.OutputField()


def package(bundle):
    head=f'---\nname: {bundle["name"]}\ndescription: {dump(bundle["description"])}\n---\n\n'
    return {'SKILL.md':head+bundle['body'],**bundle['resources']}


def export(root,library):
    for obj in library.values():
        for name,text in package(obj).items():
            path=(root/obj['name']/name).resolve()
            if not path.is_relative_to(root.resolve()):
                raise ValueError('Output outside selected experiment directory')
            path.parent.mkdir(parents=True,exist_ok=True)
            path.write_text(text,encoding='utf8',newline='\n')


def memo(p,inputs,create):
    key=sha(inputs)
    if not p.exists():
        save(p,dict(key=key,data=create()))
    result=load(p)
    if result['key']!=key:
        raise ValueError(f'Changed inputs for {p}')
    return result['data']


def discover(i,current):
    sg=load(ROOT/'segments.json')[i]
    fragment=sorted((row for group in sg['groups'].values() for row in group),key=lambda row:row['turn'])
    parent=list(current.values())
    def run():
        p=dspy.Predict(Discovery)(current_library=parent,fragment=fragment)
        return dict(reason=p.reason,capability=p.capability,proposals=[x.model_dump() for x in p.proposals])
    stage=LIB/f's{i}'
    data=memo(stage/'discover.json',[parent,fragment],run)
    candidates={x['name']:x for x in data['proposals']}
    assert len(candidates)==len(data['proposals'])
    print('DISCOVERY',i,sg['session'],[fragment[0]['turn'],fragment[-1]['turn']],list(candidates),flush=True)
    if not candidates:
        return {},{}
    field=data['capability']
    mandates={'train':['A typical nontrivial production input with a latent inconsistency.', 'Change a prerequisite and require an alternative transformation.'],
              'val':['Port between two different representations.', 'Handle a partial result with strict resource limits.'],
              'test':['Cross-industry transfer with numerical or technical constraints and a misleading default.', 'Counterexample: a customary solution breaks a mandatory invariant. Different artifact and context from assignment one.']}
    def build(role):
        existing=[c['description'] for c in parent]
        def make():
            if role=='reg':
                tasks=[dspy.Predict(Regression)(existing=existing,boundary=field).task]
            else:
                tasks=dspy.Predict(Cases)(field=field,mandates=mandates[role]).tasks
            assert len(tasks)==(1 if role=='reg' else 2) and all(len(t.criteria)==5 for t in tasks)
            return [dict(t.model_dump(),id=f'{i}-{role}-{n}') for n,t in enumerate(tasks)]
        return role,memo(stage/f'{role}.json',[field,existing if role=='reg' else mandates[role]],make)
    with ThreadPoolExecutor(3) as pool:
        banks=dict(pool.map(build,['train','val','test','reg']))
    assert len(set(t['request'] for g in banks.values() for t in g))==7
    return candidates,banks


if __name__=='__main__':
    configure()
    discover(1,{})
