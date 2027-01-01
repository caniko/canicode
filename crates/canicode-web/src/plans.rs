use crate::{app::*,locale::Msg,panels::pretty,rpc};
use canicode_plan::{PlanSourcePatch,RoutingContext,apply_plan_edit,parse_plan_document};
use canicode_protocol::{
    execution_runs::{ExecutionRun, ExecutionRunStatus, ExecutionRunsEventsResult, ExecutionRunsGetResult},
    p5::ExecutionNodeStatus,
    primitives::ExecutionRunId,
};
use t3_client::execution_runs::{DeltaOutcome, ExecutionRunStore};
use dioxus::prelude::*;
use serde_json::{json,Value};
use wasm_bindgen::{JsCast,prelude::*};
use web_sys::{Worker,WorkerOptions,WorkerType};

// Only the module worker calls this export. Return the view, not a second copy of every prompt.
#[wasm_bindgen]
pub fn plan_worker(request:&str)->Result<String,JsValue>{
    let (source,routing,edit):(String,RoutingContext,Option<PlanSourcePatch>)=serde_json::from_str(request).map_err(|e|JsValue::from_str(&e.to_string()))?;
    let mut graph=parse_plan_document(&source,&routing);
    let mut updated=None;
    if let Some(patch)=edit{
        let next=apply_plan_edit(&source,&graph.document,&patch).map_err(|e|JsValue::from_str(&e.to_string()))?;
        graph=parse_plan_document(&next,&routing);updated=Some(next);
    }
    let nodes=graph.document.threads.iter().map(|t|json!({"id":t.id,"title":t.title,"owned":t.owned_files,"dependencies":t.depends_on,"peak":t.est_peak_context,"route":graph.routes.get(&t.id)})).collect::<Vec<_>>();
    Ok(json!({"updated":updated,"title":graph.document.title,"nodes":nodes,"waves":graph.analysis.waves,"criticalPath":graph.analysis.critical_path,"diagnostics":graph.diagnostics,"ready":!graph.document.threads.is_empty() && !graph.diagnostics.iter().any(|d|d.severity==canicode_plan::DiagnosticSeverity::Error)}).to_string())
}
struct WorkerGuard(Worker);
impl Drop for WorkerGuard{fn drop(&mut self){self.0.terminate()}}
#[derive(Default)]
struct Preview{revision:u64,applied:u64,routing:RoutingContext,graph:Value,checked:Option<Value>,prepared:Value,patch:Option<Value>}
#[derive(Clone,Copy)]
struct Editor{app:App,state:Signal<Preview>,notify:Signal<rpc::Sender<()>>}
impl Editor{
    fn schedule(mut self,edit:Option<Value>){
        let mut s=self.state.write();s.revision+=1;s.patch=edit;s.checked=None;s.prepared=Value::Null;
        self.notify.peek().send(())
    }
    fn replace(mut self,source:String){self.app.plan.set(source);self.schedule(None)}
    async fn worker(mut self,mut queue:rpc::Receiver<()>)->Result<(),String>{
        let url=js_sys::Reflect::get(&window(),&"canicodeBootstrap".into()).ok().and_then(|v|v.as_string()).ok_or("Missing worker URL")?;
        let opts=WorkerOptions::new();opts.set_type(WorkerType::Module);
        let worker=WorkerGuard(Worker::new_with_options(&url,&opts).map_err(|_|"Cannot start plan worker")?);
        let (tx,mut rx)=rpc::channel();let errors=tx.clone();
        let callback=Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |e:web_sys::MessageEvent|tx.send(e.data().as_string().ok_or("Invalid plan worker response")));
        let failed=Closure::<dyn FnMut(web_sys::Event)>::new(move |_|errors.send(Err("Plan worker failed. Reopen execution plans.")));
        worker.0.set_onmessage(Some(callback.as_ref().unchecked_ref()));worker.0.set_onerror(Some(failed.as_ref().unchecked_ref()));
        while queue.recv().await.is_some(){
            // Single flight: edits made while parsing replace the pending input, never a FIFO of sources.
            while queue.try_recv().is_some(){}
            let (revision,request)={let s=self.state.peek();(s.revision,serde_json::to_string(&(&*self.app.plan.peek(),&s.routing,&s.patch)).map_err(|e|e.to_string())?)};
            worker.0.post_message(&request.into()).map_err(|_|"Could not post plan")?;
            let response=rx.recv().await.ok_or("Worker closed")??;
            if self.state.peek().revision!=revision{continue}
            let mut view:Value=serde_json::from_str(&response).map_err(|e|e.to_string())?;
            if let Some(error)=view["error"].as_str(){
                self.app.report(error);
                if self.state.peek().patch.is_some(){self.schedule(None)}
                else {return Err(format!("Plan worker: {error}"))}
                continue
            }
            if let Value::String(source)=view["updated"].take(){self.app.plan.set(source)}
            let mut s=self.state.write();s.graph=view;s.applied=revision;s.patch=None;
        }
        Ok(())
    }
    async fn check(mut self)->Result<(),String>{
        let rev=self.state.peek().revision;
        let data=json!({"projectId":&*self.app.project.peek(),"source":&*self.app.plan.peek()});
        let v=self.app.client().call("executionPlans.check",data).await?;
        if rev==self.state.peek().revision{self.state.write().checked=Some(v)}Ok(())
    }
    async fn prepare(mut self)->Result<(),String>{
        let (rev,input)={let s=self.state.peek();let checked=s.checked.as_ref().ok_or("Check this revision first")?;
            (s.revision,json!({"projectId":&*self.app.project.peek(),"source":&*self.app.plan.peek(),"requestId":rpc::id(),"expectedBindings":checked["bindings"],"expectedRolesRevision":checked["rolesRevision"],"expectedPolicySnapshot":checked["policySnapshot"]}))};
        let result=self.app.client().call("executionPlans.prepare",input).await?;
        if rev==self.state.peek().revision{
            if result["plan"].is_null(){return Err(pretty(&result["diagnostics"]))}
            self.state.write().prepared=result["plan"].clone();
        }Ok(())
    }
}
#[component]
pub fn Studio()->Element{
    let a=use_context::<App>();let state=use_signal(Preview::default);
    let (tx,rx)=use_hook(||{let (tx,rx)=rpc::channel();(tx,std::rc::Rc::new(std::cell::RefCell::new(Some(rx))))});
    let mut editor=Editor{app:a,state,notify:use_signal(||tx)};
    let mut banner=use_signal(Value::default);let mut saved=use_signal(Value::default);let mut runs=use_signal(||false);
    let mut pending=use_signal(||false);let mut roles=use_signal(String::new);
    use_future(move ||{let queue=rx.borrow_mut().take().unwrap();async move{editor.schedule(None);if let Err(e)=editor.worker(queue).await{a.report(e)}}});
    let mut context=use_resource(move ||{
        let supported=a.flag("executionPlansV1");let project=(a.project)();
        async move{if !supported || project.is_empty(){return}
            let payload=json!({"projectId":project});
            match a.client().call("executionPlans.context",payload.clone()).await{
                Ok(v)=>match serde_json::from_value::<RoutingContext>(v["routing"].clone()){
                    Ok(routing)=>{roles.set(pretty(&v["routing"]["defaults"]));editor.state.write().routing=routing;editor.schedule(None)},Err(e)=>a.report(e)
                },Err(e)=>a.report(e)
            }
            match a.client().call("executionPlans.commissioning",json!({})).await{Ok(v)=>banner.set(v),Err(e)=>a.report(e)}
            match a.client().call("executionPlans.list",payload).await{Ok(v)=>saved.set(v),Err(e)=>a.report(e)}
        }
    });
    let s=state.read();let fresh=s.applied==s.revision && s.applied!=0;let operate=a.can("orchestration:operate");
    let ready=fresh&&s.graph["ready"]==true&&a.flag("executionPlansV1")&&!pending();
    let checked=s.checked.as_ref().is_some_and(|v|!v["graph"].is_null()&&!list(&v["diagnostics"]).iter().any(|d|d["severity"]=="error"));
    let status=if banner.read()["commissioned"]==true{Msg::CommissionedStatus}else{Msg::NotCommissionedStatus};
    rsx!{section{class:"studio scroll",
        div{class:"tools",
            button{disabled:!ready,onclick:move |_|async move{pending.set(true);if let Err(e)=editor.check().await{a.report(e)}pending.set(false)},"Check"}
            button{class:"primary",disabled:!ready||!operate||!checked,onclick:move |_|async move{pending.set(true);if let Err(e)=editor.prepare().await{a.report(e)}else{let payload=json!({"projectId":&*a.project.peek()});if let Ok(v)=a.client().call("executionPlans.list",payload).await{saved.set(v)}}pending.set(false)},"{a.tr(Msg::PreparePlan)}"}
            if a.flag("executionRunsV1"){button{onclick:move |_|runs.toggle(),"{a.tr(Msg::RunDrawerTitle)}"}}
            button{onclick:move |_|{let _=window().history().and_then(|h|h.back());},"Back"}
        }
        if !a.flag("executionPlansV1"){p{"{a.tr(Msg::LocalPreviewOnlyBanner)}"}}
        if !banner.read().is_null(){details{summary{"{a.tr(Msg::CommissioningBannerTitle)} · {a.tr(status)}"}pre{"{pretty(&banner.read())}"}}}
        div{class:"split",
            textarea{id:"plan-source",aria_label:"Plan source",spellcheck:"false",value:"{a.plan}",oninput:move |e|editor.replace(e.value())}
            section{id:"graph",class:"scroll",aria_label:"Dependency graph","data-revision":if fresh{Some(s.applied.to_string())}else{None},
                if !fresh{p{role:"status","Updating graph…"}}else{
                    h2{"{text(&s.graph,\"title\")}"}
                    for d in list(&s.graph["diagnostics"]){
                        {let line=d["line"].as_u64().unwrap_or(1) as usize;let message=text(d,"message");let fix=text(d,"fix");rsx!{button{class:"diagnostic",onclick:move |_|jump(line),"Line {line}: {message} {fix}"}}}
                    }
                    if let Some(result)=&s.checked{pre{"{pretty(&result[\"diagnostics\"])}"}details{summary{"Bindings"}pre{"{pretty(&result[\"bindings\"])}"}}}
                    if !list(&s.graph["waves"]).is_empty(){button{onclick:move |_|{let patch=json!({"kind":"refresh-summary","waves":state.peek().graph["waves"]});editor.schedule(Some(patch))},"Refresh summary"}}
                    for (n,wave) in list(&s.graph["waves"]).iter().enumerate(){h3{"Wave {n+1}"}p{"{pretty(wave)}"}}
                    for node in list(&s.graph["nodes"]){
                        {let id=text(node,"id").to_owned();let title=text(node,"title");let critical=list(&s.graph["criticalPath"]).contains(&node["id"]);rsx!{
                            details{class:if critical{"critical"},summary{"{id} · {title}"}
                                label{"Thread title" input{value:title,onchange:move |e|editor.schedule(Some(json!({"kind":"update-thread","threadId":id,"changes":{"title":e.value()}})))}}
                                pre{"{pretty(node)}"}
                            }
                        }}
                    }
                }
            }
        }
        if a.flag("executionPlansV1"){
            details{summary{"Model role defaults"}textarea{aria_label:"Role pins",value:"{roles}",oninput:move |e|roles.set(e.value())}
                button{disabled:!operate,onclick:move |_|async move{
                    let Ok(defaults)=serde_json::from_str::<Value>(&roles.peek())else{a.report("Invalid role pins");return};
                    let payload=json!({"projectId":&*a.project.peek(),"expectedRevision":state.peek().routing.roles_revision,"defaults":defaults});
                    match a.client().call("executionPlans.setDefaults",payload).await{Ok(_)=>context.restart(),Err(e)=>a.report(e)}
                },"Save defaults"}}
            details{summary{"{a.tr(Msg::PreparedPlansTitle)}"}
                for plan in list(&saved.read()["plans"]){
                    {let id=text(plan,"planId").to_owned();let other=id.clone();rsx!{
                        button{onclick:move |_|{let input=json!({"projectId":&*a.project.peek(),"planId":id});spawn(async move{match a.client().call("executionPlans.get",input).await{
                            Ok(v) if !v["plan"].is_null()=>{editor.replace(text(&v["plan"],"source").to_owned());editor.state.write().prepared=v["plan"].clone()},Ok(_)=>a.report("Plan no longer available"),Err(e)=>a.report(e)}});},"{other}"}
                        button{disabled:!operate,onclick:move |_|{let input=json!({"projectId":&*a.project.peek(),"planId":other});spawn(async move{match a.client().call("executionPlans.delete",input).await{Ok(_)=>context.restart(),Err(e)=>a.report(e)}});},"Delete"}
                    }}
                }
            }
        }
        if !s.prepared.is_null(){p{role:"status","Prepared: {text(&s.prepared,\"planId\")}"}}
        if runs() && a.flag("executionRunsV1"){RunDrawer{plan:s.prepared.clone(),open:runs}}
    }}
}
fn jump(line:usize){if let Some(el)=element::<web_sys::HtmlTextAreaElement>("plan-source"){
    let value=el.value();let start=value.split_inclusive('\n').take(line.saturating_sub(1)).map(|l|l.encode_utf16().count()).sum::<usize>() as u32;
    let _=el.focus();let _=el.set_selection_range(start,start);
}}

struct DrawerRun {
    id: ExecutionRunId,
    store: ExecutionRunStore,
}

impl DrawerRun {
    fn snapshot(&self) -> Option<&ExecutionRun> {
        self.store.get(&self.id)?.run.as_ref()
    }
}

async fn revisions(a: App, id: String, mut current: Signal<Option<DrawerRun>>) -> Result<(), String> {
    let input = json!({"projectId": &*a.project.peek(), "runId": id});
    'snapshot: loop {
        let value = a.client().call("executionRuns.get", input.clone()).await?;
        let result: ExecutionRunsGetResult = serde_json::from_value(value).map_err(|e| e.to_string())?;
        let run = result.run.ok_or("Run not found")?;
        if run.id.as_str() != id || run.project_id.as_str() != *a.project.peek()
            || run.environment_id.as_str() != *a.env.peek()
        {
            return Err("Run scope mismatch".into());
        }
        let mut query = input.clone();
        query["afterRevision"] = json!(run.revision);
        {
            let mut state = current.write();
            let drawer = state.get_or_insert_with(|| DrawerRun {
                id: run.id.clone(),
                store: ExecutionRunStore::default(),
            });
            if !drawer.store.apply_snapshot(run) {
                return Err("Run snapshot is older than the event stream".into());
            }
        }
        let mut stream = a.client().subscribe("executionRuns.events", query);
        while let Some(value) = stream.next().await {
            let delta: ExecutionRunsEventsResult = serde_json::from_value(value?).map_err(|e| e.to_string())?;
            let mut state = current.write();
            let drawer = state.as_mut().ok_or("Run closed")?;
            let run = drawer.snapshot().ok_or("Run closed")?;
            if delta.run.id != run.id || delta.run.environment_id != run.environment_id
                || delta.run.project_id != run.project_id || delta.run.prepared_plan_id != run.prepared_plan_id
            {
                return Err("Run revision scope mismatch".into());
            }
            if drawer.store.apply_delta(delta) == DeltaOutcome::ResyncRequired {
                continue 'snapshot;
            }
        }
        return Ok(());
    }
}
#[component]
fn RunDrawer(plan:Value,mut open:Signal<bool>)->Element{
    let a=use_context::<App>();let mut catalog=use_signal(Value::default);let mut selected=use_signal(String::new);let mut current=use_signal(||None::<DrawerRun>);
    let mut branch=use_signal(||text(&a.current(),"branch").to_owned());let mut parallel=use_signal(||1u8);
    use_future(move ||async move{let query=json!({"projectId":&*a.project.peek()});match a.client().call("executionRuns.list",query).await{Ok(v)=>catalog.set(v),Err(e)=>a.report(e)}});
    use_resource(move ||{let id=selected();async move{current.set(None);if !id.is_empty() && let Err(e)=revisions(a,id,current).await{a.report(e)}}});
    let can=a.can("orchestration:operate");let state=current.read();let run=state.as_ref().and_then(DrawerRun::snapshot);let status=run.map(|r|r.status);
    let running=status==Some(ExecutionRunStatus::Running);let paused=status==Some(ExecutionRunStatus::Paused);
    let command=move |method:&'static str,node:Option<String>|{
        let r=current.peek();let Some(run)=r.as_ref().and_then(DrawerRun::snapshot) else{return};let mut input=json!({"projectId":run.project_id,"runId":run.id,"expectedRevision":run.revision});
        if let Some(id)=node{input["planThreadId"]=json!(id)}a.action(method,input)
    };
    rsx!{aside{class:"runs",aria_label:"Execution run",button{onclick:move |_|open.set(false),"Close"}h2{"{a.tr(Msg::RunDrawerTitle)}"}
        for run in list(&catalog.read()["runs"]){{let id=text(run,"id").to_owned();rsx!{button{onclick:move |_|selected.set(id.clone()),"{id} · {text(run,\"status\")}"}}}}
        label{"Base branch" input{value:"{branch}",oninput:move |e|branch.set(e.value())}}
        label{"Concurrency" input{r#type:"number",min:1,max:16,value:"{parallel}",oninput:move |e|parallel.set(e.value().parse::<u8>().unwrap_or(1).clamp(1,16))}}
        button{disabled:!can||running||paused||plan.is_null()||branch.read().trim().is_empty(),onclick:move |_|{
            let input=json!({"projectId":&*a.project.peek(),"requestId":rpc::id(),"preparedPlanId":plan["planId"],"baseBranchRef":branch(),"maxConcurrency":parallel(),"expectedRolesRevision":plan["compiled"]["rolesRevision"],"expectedPolicySnapshot":plan["compiled"]["policySnapshot"]});
            spawn(async move{match a.client().call("executionRuns.start",input).await{Ok(v)=>selected.set(text(&v["run"],"id").to_string()),Err(e)=>a.report(e)}});
        },"{a.tr(Msg::StartRun)}"}
        if let Some(r)=run{
            h3{"{r.status:?} · revision {r.revision}"}
            for phase in &r.phase_states {
                p { "{phase.phase_id} · {phase.status:?} · {phase.approved_threads}/{phase.total_threads} approved" }
            }
            for gate in &r.external_gates {
                p { "{gate.gate_id} · {gate.status:?}" }
            }
            button{disabled:!can||!running,onclick:move |_|command("executionRuns.pause",None),"{a.tr(Msg::PauseRun)}"}
            button{disabled:!can||!paused,onclick:move |_|command("executionRuns.resume",None),"{a.tr(Msg::ResumeRun)}"}
            button{disabled:!can||!(running||paused),onclick:move |_|command("executionRuns.cancel",None),"{a.tr(Msg::CancelRun)}"}
            for (id,node) in &r.nodes{
                details{summary{"{id} · {node.node.status:?} · {node.node.peak_tokens_observed} tokens"}pre{"{pretty(&json!(node))}"}
                    if can && r.status!=ExecutionRunStatus::Completed && matches!(node.node.status,ExecutionNodeStatus::Failed|ExecutionNodeStatus::Blocked|ExecutionNodeStatus::Cancelled){
                        {let id=id.as_str().to_owned();rsx!{button{onclick:move |_|command("executionRuns.retryNode",Some(id.clone())),"{a.tr(Msg::RetryNode)}"}}}
                    }
                }
            }
        }
    }}
}
