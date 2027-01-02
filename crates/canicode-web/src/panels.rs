use crate::{app::*,locale::{self,Msg},rpc,terminal::Terminal};
use dioxus::prelude::*;
use serde_json::{json,Value};

const PANELS:[&str;10]=["Git","Diff","Pull request","Files","Preview","Operator requests","Autopilot","Tools","Terminal","Settings"];
#[component]
pub fn Panel(name:String)->Element{
    let mut a=use_context::<App>();let mut query=use_signal(String::new);
    let title=match name.as_str(){"Operator requests"=>a.tr(Msg::OperatorRequestsTitle),"Autopilot"=>a.tr(Msg::AutopilotTitle),"Tools"=>a.tr(Msg::ToolsTabTitle),_=>&name};
    use_effect(||{
        if let Some(dialog)=element::<web_sys::HtmlDialogElement>("drawer"){
            let _=dialog.show_modal();
            if let Some(command)=element::<web_sys::HtmlInputElement>("command-filter"){
                let _=command.focus();
            }
        }
    });
    rsx!{dialog{id:"drawer",aria_labelledby:"panel-title",
        header{h2{id:"panel-title","{title}"}button{onclick:move |_|a.panel.set(String::new()),"Close"}}
        match name.as_str(){
            "Commands"|"Work"=>rsx!{
                input{id:"command-filter",aria_label:"Find a command",placeholder:"Find a command",oninput:move |e|query.set(e.value())}
                for target in PANELS.into_iter().chain(["Environments","Execution plans"]).filter(|s|s.to_lowercase().contains(&query.read().to_lowercase())){
                    button{class:"command",disabled:(!a.peer.read().is_empty() && !matches!(target,"Environments"|"Settings")) || (target=="Terminal" && !a.can("terminal:operate")) || (matches!(target,"Preview"|"Terminal"|"Operator requests"|"Diff"|"Autopilot") && a.thread.read().is_empty()),onclick:move |_|{if target=="Execution plans"{a.plans(None)}else{a.panel.set(target.to_owned())}},"{target}"}
                }
            },
            "Preview"=>rsx!{crate::preview::Browser{}},
            "Settings"=>rsx!{Settings{}},"Environments"=>rsx!{Environments{}},"Terminal"=>rsx!{Terminal{}},"Autopilot"=>rsx!{Autopilot{}},
            "Tools"=>rsx!{Tools{}},_=>rsx!{Inspector{name:name.clone()}}
        }
    }}
}
#[component]
fn Settings()->Element{
    let mut a=use_context::<App>();let project=a.workspace();let mut instance=use_signal(String::new);let mut model=use_signal(String::new);
    rsx!{
        label{"Language" select{value:locale::LANGS[*a.locale.read()],onchange:move |e|{a.locale.set(locale::resolve(&e.value()));save("language",&e.value())},for language in locale::LANGS{option{value:language,"{language}"}}}}
        label{input{r#type:"checkbox",checked:*a.light.read(),onchange:move |e|{a.light.set(e.checked());save("theme",if e.checked(){"light"}else{"dark"})}}"Light appearance"}
        h3{"New thread model"}p{"{text(&project[\"defaultModelSelection\"],\"model\")}"}
        input{aria_label:"Provider instance",placeholder:"Provider instance",oninput:move |e|instance.set(e.value())}
        input{aria_label:"Model",placeholder:"Model",oninput:move |e|model.set(e.value())}
        button{disabled:instance.read().trim().is_empty()||model.read().trim().is_empty(),onclick:move |_|{
            if let Some(p)=a.projects.write().iter_mut().find(|p|p["id"]==*a.project.peek()){p["defaultModelSelection"]=json!({"instanceId":instance(),"model":model()})}
        },"Use for this session"}
        h3{"Shortcuts"}p{"Ctrl K · Commands"}p{"Ctrl F · Find"}p{"Ctrl , · Settings"}p{"Ctrl ` · Terminal"}p{"Shift Enter · New line"}p{"Alt Enter · Queue while running"}
    }
}
#[component]
fn Environments()->Element{
    let a=use_context::<App>();let mut links=use_signal(Vec::<Value>::new);let mut thread=use_signal(String::new);
    use_future(move ||async move{match a.client().call("peerLinks.names",json!({})).await{Ok(v)=>links.set(list(&v["links"]).to_vec()),Err(e)=>a.report(e)}});
    rsx!{button{onclick:move |_|{let project=a.project.peek().clone();a.select(String::new(),project,String::new(),true)},"{a.env} · This server"}
        if !links.read().is_empty(){p{"Open a thread on a linked environment (read only)."}input{aria_label:"Thread ID",placeholder:"Thread ID",oninput:move |e|thread.set(e.value())}
            for link in links.read().iter(){{let id=text(link,"environmentId").to_owned();let label=text(link,"label");rsx!{button{disabled:thread.read().trim().is_empty(),onclick:move |_|a.select(id.clone(),String::new(),thread(),true),"{label}"}}}}
        }else{p{"No linked environments."}}
    }
}
#[component]
fn Tools()->Element{
    let a=use_context::<App>();let config=a.config.read();let current=a.current();
    rsx!{h3{"Delegation readiness"}
        for p in list(&config["providers"]){
            article{strong{"{text(p,\"displayName\")} {text(p,\"instanceId\")}"}
                for field in ["status","readiness","freshness","capabilities","scopedDelegation","readOnlyDelegation"]{if let Some(v)=p.get(field){p{"{field}: {v}"}}}
            }
        }
        h3{"Execution evidence"}
        for field in ["executionEvidence","delegatedFrom","subagents","pendingBackgroundTasks","capabilityDecisions"]{if let Some(v)=current.get(field){details{summary{"{field}"}pre{"{pretty(v)}"}}}}
        if current.get("executionEvidence").is_none(){p{"No verified model evidence for this thread."}}
    }
}
#[component]
fn Autopilot()->Element{
    let a=use_context::<App>();let mut shift=use_signal(Value::default);let mut ready=use_signal(||false);let mut confirm=use_signal(||false);
    use_future(move ||async move{let mut stream=a.client().subscribe("autopilot.subscribe",json!({}));while let Some(v)=stream.next().await{match v{Ok(v)=>{shift.set(v);ready.set(true)},Err(e)=>a.report(e)}}});
    let can=a.can("orchestration:operate");let active=shift.read();let status=text(&active,"status");let thread=a.current();let full=thread["runtimeMode"]=="full-access";
    rsx!{p{"{status}"}
        if ready() && (active.is_null() || status=="finished"){
            p{"Run this thread for up to 30 minutes, one task at a time."}
            if full{label{input{r#type:"checkbox",onchange:move |e|confirm.set(e.checked())}"Allow full access for this shift"}}
            button{disabled:!can || a.thread.read().is_empty() || (full && !confirm()),onclick:move |_|{
                let thread=a.current();a.action("autopilot.start",json!({"scope":"thread","expectedShiftId":shift.peek()["shiftId"],"shiftId":rpc::id(),"durationMinutes":30,"concurrency":1,"acknowledgeFullAccess":confirm(),"members":[{"threadId":thread["id"],"projectId":thread["projectId"],"runtimeMode":thread["runtimeMode"],"expectedRunId":thread["activeRunId"]}]}))},"Start shift"}
        }else if matches!(status,"paused"|"running"){
            for action in [if status=="running"{"pause"}else{"resume"},"stop"]{button{disabled:!can,onclick:move |_|a.action("autopilot.control",json!({"shiftId":shift.peek()["shiftId"],"action":action})),"{action}"}}
            for m in list(&active["members"]){pre{"{pretty(m)}"}}
        }
    }
}
pub fn pretty(v:&Value)->String{serde_json::to_string_pretty(v).unwrap_or_default()}

fn diff_turn(projection:&Value)->Option<u64>{
    // Match CheckpointDiffQuery: stopped runs count, but active runs and stale checkpoints don't.
    let runs:std::collections::HashSet<_>=list(&projection["runs"]).iter()
        .filter(|run|matches!(text(run,"status"),"completed"|"interrupted"|"cancelled"))
        .filter_map(|run|run["id"].as_str()).collect();
    list(&projection["checkpoints"]).iter()
        .filter(|c|matches!(text(c,"status"),"ready"|"missing") && runs.contains(text(c,"runId")))
        .filter_map(|c|c["appRunOrdinal"].as_u64()).max()
}

async fn inspect(client:rpc::Rpc,method:&str,mut payload:Value)->rpc::Reply{
    if method=="orchestration.getFullThreadDiff"{
        let projection=client.call("orchestration.getThreadProjection",payload.clone()).await?;
        let Some(turn)=diff_turn(&projection) else{return Ok(json!({"diff":""}))};
        payload["toTurnCount"]=json!(turn);
    }
    client.call(method,payload).await
}

#[component]
fn Inspector(name:String)->Element{
    let a=use_context::<App>();let mut path=use_signal(String::new);let mut content=use_signal(Value::default);let mut note=use_signal(String::new);
    let cwd=a.cwd(&a.current());
    let input=match name.as_str(){
        "Git"=>("vcs.refreshStatus",json!({"cwd":cwd})),
        "Files"=>("projects.listEntries",json!({"cwd":cwd})),
        "Operator requests"=>("operatorRequests.listPending",json!({"threadId":&*a.thread.read()})),
        "Diff"=>("orchestration.getFullThreadDiff",json!({"threadId":&*a.thread.read()})),
        _=>("",Value::Null)
    };
    let mut refresh=use_resource(move ||{let (method,payload)=input.clone();async move{
        if !method.is_empty(){match inspect(a.client(),method,payload).await{Ok(v)=>content.set(v),Err(e)=>a.report(e)}}
    }});
    let v=content.read();
    rsx!{
        if matches!(name.as_str(),"Files"|"Pull request"){
            input{aria_label:"Path, URL or reference",placeholder:if name=="Files"{"File path"}else{"PR number or URL"},value:"{path}",oninput:move |e|path.set(e.value())}
            {let name=name.clone();rsx!{button{disabled:path.read().is_empty(),onclick:move |_|{
                let (method,payload)=match name.as_str(){"Files"=>("projects.readFile",json!({"cwd":cwd,"relativePath":path()})),_=>("git.resolvePullRequest",json!({"cwd":cwd,"reference":path()}))};
                spawn(async move{match a.client().call(method,payload).await{Ok(v)=>content.set(v),Err(e)=>a.report(e)}});
            },"Open"}}}
        }
        if name!="Pull request"{button{onclick:move |_|refresh.restart(),"Refresh"}}
        if name=="Operator requests"{
            if list(&v["requests"]).is_empty(){p{"No pending requests"}}
            for request in list(&v["requests"]){article{h3{"{text(request,\"title\")}"}pre{"{pretty(request)}"}
                input{aria_label:"Response note",oninput:move |e|note.set(e.value())}
                for status in ["submitted","declined"]{{let id=request["requestId"].clone();rsx!{button{disabled:!a.can("orchestration:operate"),onclick:move |_|{let payload=json!({"requestId":id,"status":status,"threadId":&*a.thread.peek(),"note":note()});spawn(async move{match a.client().call("operatorRequests.answer",payload).await{Ok(_)=>refresh.restart(),Err(e)=>a.report(e)}});},"{status}"}}}}
            }}
        }else if let Some(entries)=v["entries"].as_array(){for file in entries{{let p=text(file,"path").to_owned();let label=p.clone();rsx!{button{class:"command",onclick:move |_|path.set(p.clone()),"{label}"}}}}}
        else if !v.is_null(){pre{"{v[\"contents\"].as_str().or(v[\"diff\"].as_str()).map(str::to_string).unwrap_or_else(||pretty(&v))}"}}
    }
}
