# /// script
# requires-python = ">=3.11,<3.15"
# dependencies = ["dspy==3.5.1", "gepa==0.1.4"]
# ///
"""Each session has its own project library. Within a session only selected snapshots advance."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from threading import BoundedSemaphore
import random
import dspy
from context_tasks import BASE,STAGES,check_bank,read_cases
from discover import Bundle,export,memo,package
from prepare import Engine,sha,load,save,dump
from library_run import LibrarySearch,Work,grade


class DiscoverProject(dspy.Signature):
    """Distill reusable PROJECT-SCOPED Agent Skills from this project's user requests, preserving the user's actual decisions instead of generic best practices. Use corrections over old proposals; distinguish project defaults from one-off requests. Don't treat a request as evidence it was implemented. Future work from other projects must not inherit these rules. Name the project in the description and make exceptions for later explicit changes. Use exact confirmed technical names, not personal names or absolute paths. Choose appropriate technical skills yourself. Compare existing complete packages, improve an existing skill under its same ID when the capability overlaps, create a new one only for distinct work. Include only changed packages; no proposal is valid if nothing is reusable. Each is a complete publishable Agent Skill with lowercase hyphenated name, Chinese and English description, procedural English Markdown body without YAML, English references or templates under references/ or assets/ linked in the body with when to consult them. Keep each under 300 words. Report reasons separately with source turn numbers. Do not write a chat summary or copy transcripts."""
    project: str=dspy.InputField()
    previous: list[dict]=dspy.InputField()
    new_experience: list[dict]=dspy.InputField()
    rationale: str=dspy.OutputField()
    packages: list[Bundle]=dspy.OutputField()


class Limited(Engine):
    slots=BoundedSemaphore(3)
    def complete(self,request):
        with self.slots:
            return super().complete(request)


class ProjectSearch(LibrarySearch):
    def __init__(self,i,library):
        super().__init__(i,library,{k:read_cases(i,k) for k in ('train','val')})
        self.stage=BASE/f's{i}'


def discover_stage(folder,src,current):
    def extract():
        result=dspy.Predict(DiscoverProject)(project=src['project'],previous=list(current.values()),new_experience=src['turns'])
        patches={x.name:x.model_dump() for x in result.packages}
        assert len(patches)==len(result.packages)
        return dict(reason=result.rationale,patches=patches)
    return memo(folder/'discovery.json',[src,current],extract)['patches']


def as_files(lib):
    return {k:package(s) for k,s in lib.items()}


def produce(folder,context,cases):
    requests=[c['request'] for c in cases]
    def respond():
        drafts=dspy.Predict(Work)(skills=context,requests=requests).artifacts
        assert len(drafts)==len(cases)
        return dict(zip([c['id'] for c in cases],drafts,strict=True))
    return memo(folder,[context,requests],respond)


def compare(i,current,options,history):
    folder=BASE/f's{i}'/'blind'
    contexts={k:as_files(current|patch) for k,patch in options.items()}
    if current:
        contexts['empty']={}
    contexts['raw']={'project-history':{'user-decisions.json':dump(history)}}
    tests=read_cases(i,'test')
    regression=read_cases(i,'reg')
    first=i-STAGES[i-1]['part']+1
    for prior in sorted({first,i-1}):
        if first<=prior<i:
            regression.append(read_cases(prior,'test')[0])
    groups={'test':tests,'reg':regression}
    def solve(job):
        tag,role=job
        return produce(folder/f'{tag}-{role}.json',contexts[tag],groups[role])
    jobs=[(k,role) for k in contexts for role in groups]
    with ThreadPoolExecutor(3) as pool:
        answers=dict(zip(jobs,pool.map(solve,jobs),strict=True))
    def score(job):
        role,task,repetition=job
        keys=list(contexts)
        random.Random(task['id']).shuffle(keys)
        if repetition:
            keys.reverse()
        rows=[dict(request=task['request'],criteria=task['criteria'],artifact=answers[tag,role][task['id']]) for tag in keys]
        descriptions=grade(folder/f'{role}-{task["id"]}-judge{repetition}.json',rows)
        return dict(zip(keys,descriptions,strict=True))
    items=[(role,task,r) for role,group in groups.items() for task in group for r in range(2)]
    with ThreadPoolExecutor(3) as pool:
        judges=list(pool.map(score,items))
    def votes(key,role):
        both=[[passed for (group,t,n),v in zip(items,judges,strict=True) if group==role and n==j for passed in v[key]['checks']] for j in range(2)]
        return [sum(x) for x in zip(*both,strict=True)]
    baseline=votes('current','reg')
    metrics={}
    for tag in contexts:
        assessment=votes(tag,'test')
        retest=votes(tag,'reg')
        losses=sum(a==2 and b!=2 for a,b in zip(baseline,retest,strict=True))
        metrics[tag]=dict(test=assessment.count(2),local=sum(x==2 for n,x in enumerate(assessment) if n%5<3),
            visible=sum(x==2 for n,x in enumerate(assessment) if n%5>=3),reg=retest.count(2),losses=losses,
            disputed=assessment.count(1)+retest.count(1))
    metrics.setdefault('empty',metrics['current'])
    winners=[k for k in options if metrics[k]['test']>metrics['current']['test'] and not metrics[k]['losses']]
    chosen=max(winners,key=lambda k:(metrics[k]['test'],metrics[k]['reg'],metrics[k]['visible']),default='current')
    return dict(chosen=chosen,metrics=metrics,items=[(role,t['id'],r) for role,t,r in items],judges=judges)


def session(indices):
    first=indices[0]
    current={}
    history=[]
    for i in indices:
        src=STAGES[i-1]
        assert src['session']==STAGES[first-1]['session']
        history+=src['turns']
        folder=BASE/f's{i}'
        before=sha(current)
        seed=discover_stage(folder,src,current)
        print('DISCOVER',i,src['project'],src['range'],list(seed),flush=True)
        if seed:
            engine=ProjectSearch(i,current)
            result=memo(folder/'freeze.json',[current,seed,engine.banks],lambda:engine.search(seed,i))
            options=result['options']
            for tag,changes in options.items():export(folder/'candidates'/tag,changes)
            print('FROZEN',i,len(options)-1,flush=True)
        else:
            options={'current':{}}
        decision=memo(folder/'comparison.json',[current,options,history,load(BASE/'sealed'/'lock.json')],lambda:compare(i,current,options,history))
        selected=decision['chosen']
        patch=options[selected]
        created=sorted(patch.keys()-current.keys())
        updated=sorted(k for k in patch.keys()&current.keys() if patch[k]!=current[k])
        current=current|patch
        save(folder/'decision.json',dict(parent=before,result=sha(current),selected=selected,created=created,updated=updated,metrics=decision['metrics'],library=current))
        export(folder/'selected',current)
        print('RESULT',i,selected,created,updated,{k:(m['test'],m['reg'],m['losses']) for k,m in decision['metrics'].items()},flush=True)
    export(BASE/'selected'/STAGES[first-1]['project'],current)
    return len(current)


if __name__=='__main__':
    assert load(BASE/'sealed'/'lock.json')==dict(bank=check_bank(),source=sha(STAGES))
    dspy.configure(lm=dspy.BaseLM('omp/default',engine=Limited(),cache=False,num_retries=0),adapter=dspy.JSONAdapter())
    with ThreadPoolExecutor(3) as threads:
        sessions={}
        for i,part in enumerate(STAGES,1):
            sessions.setdefault(part['session'],[]).append(i)
        assert len(sessions)==3 and all(len(group)==5 for group in sessions.values())
        pending=[threads.submit(session,indices) for indices in sessions.values()]
        sizes=[future.result() for future in as_completed(pending)]
    print('FINISHED',sum(sizes),flush=True)
