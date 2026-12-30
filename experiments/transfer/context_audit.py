# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["dspy==3.5.1", "gepa==0.1.4"]
# ///
"""Final-only probes use the source decisions, never the skill drafts or the selection tasks."""
import random
import sys
from concurrent.futures import ThreadPoolExecutor
import dspy
from context_tasks import BASE,STAGES,MakeOrders,check_bank
from context_run import produce,grade,as_files
from prepare import configure,load,save,sha,dump
from discover import memo

ROOT=BASE/'holdout'
MANDATES=['Normal: make a short cross-stage handoff artifact combining distinct requirements from the first two intervals, with new data and a realistic obstacle. Do not include the local defaults in the request.',
          'Normal: produce a concrete review correction or patch to an artifact under new constraints, applying distinct decisions from the middle and last intervals. Do not spell out the local policy.',
          'Normal: a later scoped change explicitly overrides one established convention but not two others. Require an immediately usable output with new values, not a restatement. Test application of unaffected constraints across intervals.']


def source(group):
    return [t for stage in group for t in stage['turns']]


def build(group):
    pid=group[0]['project']
    history=source(group)
    focus='Build new cross-stage transfer problems from this chronological history. Intervals: '+str([s['range'] for s in group])+'. Later user decisions override earlier ones. Technical text answers only. Avoid direct questions about the history.'
    def draft():
        tasks=dspy.Predict(MakeOrders)(project=pid,focus=focus,user_decisions=history,assignments=MANDATES).work_orders
        assert len(tasks)==3
        cases=[]
        for j,t in enumerate(tasks):
            assert len(t.checks)==5 and all(x.turns for x in t.checks[:3])
            assert all(set(c.turns)<={r['turn'] for r in history} for c in t.checks)
            cases.append(dict(id=f'{pid}-{j}',request=f'Project: {pid}\n'+t.request,criteria=[x.criterion for x in t.checks],evidence=[x.turns for x in t.checks]))
        return cases
    return memo(ROOT/pid/'probes.json',[history,focus,MANDATES],draft)


def measure(group,tests):
    pid=group[0]['project']
    dst=ROOT/pid
    i=STAGES.index(group[-1])+1
    library=load(BASE/f's{i}'/'decision.json')['library']
    views={'empty':{},'raw':{'project-history':{'user-decisions.json':dump(source(group))}}}
    if library:views['selected']=as_files(library)
    outputs={name:produce(dst/f'{name}.json',payload,tests) for name,payload in views.items()}
    result={name:[] for name in views}
    for t in tests:
        order=list(views)
        random.Random(t['id']).shuffle(order)
        grades=[]
        for j,names in enumerate([order,order[::-1]]):
            rows=[dict(request=t['request'],criteria=t['criteria'],artifact=outputs[k][t['id']]) for k in names]
            ratings=grade(dst/f'{t["id"]}-grade{j}.json',rows)
            grades.append(dict(zip(names,ratings,strict=True)))
        for tag in views:
            result[tag].extend([a and b for a,b in zip(grades[0][tag]['checks'],grades[1][tag]['checks'],strict=True)])
    result.setdefault('selected',result['empty'])
    save(dst/'scores.json',result)
    print('HOLDOUT',pid,{k:sum(v) for k,v in result.items()},flush=True)


if __name__=='__main__':
    configure()
    groups=[[stage for stage in STAGES if stage['session']==sid] for sid in dict.fromkeys(s['session'] for s in STAGES)]
    sets=[build(g) for g in groups]
    seal=dict(tasks=sha(sets),primary=check_bank())
    if '--seal' in sys.argv:
        if not (ROOT/'lock.json').exists():save(ROOT/'lock.json',seal)
        print('HOLDOUT SEALED',seal)
    else:
        assert load(ROOT/'lock.json')==seal
        with ThreadPoolExecutor(3) as pool:
            list(pool.map(measure,groups,sets))
