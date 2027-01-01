use crate::{app::*,rpc,locale::Msg};
use dioxus::prelude::*;
use serde_json::{json,Value};
use t3_client::{actions::ClientAction,reducers::{ClientState,reduce},row_models::{TimelineBlock,TimelineRole,TimelineRowModel},transport::HttpRequest};
use canicode_protocol::orchestration::expand_record_id_table;

fn row(item:&Value)->TimelineRowModel{
    let kind=text(item,"type");
    let (role,label)=match kind {"user_message"=>(TimelineRole::User,"You"),"assistant_message"=>(TimelineRole::Assistant,"Assistant"),_=>(TimelineRole::System,kind)};
    let body=["text","markdown","message","command","title","summary","content"].iter().find_map(|k|item[k].as_str()).unwrap_or_default();
    TimelineRowModel{id:text(item,"id").into(),role,author_label:label.replace('_'," "),timestamp_label:text(item,"createdAt").into(),blocks:vec![TimelineBlock::MarkdownText{text:body.to_string()}]}
}
fn upsert(rows:&mut Vec<TimelineRowModel>,item:&Value){
    let r=row(item);
    if let Some(old)=rows.iter_mut().rev().find(|v|v.id==r.id){*old=r}else{rows.push(r)}
}
fn refresh(state:&mut ClientState){if !state.search_query.is_empty(){let query=state.search_query.clone();reduce(state,ClientAction::SetSearchQuery{query});}}
async fn stream(a:App,mut state:Signal<ClientState>,mut cursor:Signal<String>,mut extras:Signal<Vec<Value>>)->Result<(),String>{
    let thread=a.thread.peek().clone();if thread.is_empty(){return Ok(())}
    let peer=a.peer.peek().clone();
    let mut sub=if peer.is_empty(){a.client().subscribe("orchestration.subscribeThread",json!({"threadId":thread,"acceptBoundedSnapshot":true,"requestCompletionMarker":true}))}else{a.client().subscribe("peerLinks.subscribeThread",json!({"environmentId":peer,"threadId":thread}))};
    let mut sequence=0;
    while let Some(event)=sub.next().await{
        let mut v=event?;
        let mut s=state.write();
        match text(&v,"kind"){
            "snapshot"=>{
                expand_record_id_table(&mut v,Some("projection"));
                sequence=v["snapshotSequence"].as_u64().unwrap_or_default();cursor.set(text(&v,"historyCursor").into());
                let p=&v["projection"];
                s.timeline_rows=list(&p["visibleTurnItems"]).iter().map(|v|row(&v["item"])).collect();
                if p.get("visibleTurnItems").is_none(){s.timeline_rows=list(&p["turnItems"]).iter().map(row).collect()}
                extras.set(["runtimeRequests","subagents","plans"].iter().flat_map(|key|list(&p[key])).filter(|v|!matches!(text(v,"status"),"resolved"|"cancelled")).cloned().collect());
                for item in list(&p["visibleTurnItems"]){if matches!(text(&item["item"],"type"),"todo_list"|"subagent"|"file_change"|"operator_request"){extras.write().push(item["item"].clone());}}
            },
            "event"=>{
                let next=v["sequence"].as_u64().unwrap_or(sequence+1);if next<=sequence{continue}sequence=next;
                let event=&v["event"];let data=&event["payload"];
                match text(event,"type"){
                    "turn-item.updated"=>{upsert(&mut s.timeline_rows,data);if matches!(text(data,"type"),"todo_list"|"subagent"|"file_change"|"approval_request"|"user_input_request"|"operator_request"){extras.write().retain(|v|v["id"]!=data["id"]);extras.write().push(data.clone())}},
                    "runtime-request.opened"|"runtime-request.updated"|"subagent.updated"=>{extras.write().retain(|v|v["id"]!=data["id"]);extras.write().push(data.clone())},
                    "runtime-request.resolved"=>extras.write().retain(|v|v["id"]!=data["id"]),_=>continue,
                }
            },_=>continue
        }
        refresh(&mut s);
    }
    Ok(())
}
async fn earlier(a:App,mut state:Signal<ClientState>,mut cursor:Signal<String>)->Result<(),String>{
    let thread=a.thread.peek().clone();let peer=a.peer.peek().clone();let before=cursor.peek().clone();
    let mut page=if !peer.is_empty(){a.client().call("peerLinks.threadHistoryPage",json!({"environmentId":peer,"threadId":thread,"cursor":before})).await?}else{
        rpc::http(HttpRequest::get(format!("/api/orchestration/threads/{}/history?cursor={}",encode(&thread),encode(&before)))).await?};
    if *cursor.peek()!=before{return Ok(())}
    expand_record_id_table(&mut page,None);
    let mut s=state.write();let existing:std::collections::HashSet<_>=s.timeline_rows.iter().map(|r|r.id.as_str()).collect();
    let mut rows:Vec<_>=list(&page["items"]).iter().map(|v|row(&v["item"])).filter(|r|!existing.contains(r.id.as_str())).collect();
    if page["detached"]==true {
        rows.push(TimelineRowModel{
            id:format!("gap-{before}"),role:TimelineRole::System,
            author_label:"History gap".into(),timestamp_label:String::new(),
            blocks:vec![TimelineBlock::MarkdownText{text:"Some messages between these pages are unavailable.".into()}],
        });
    }
    rows.append(&mut s.timeline_rows);s.timeline_rows=rows;refresh(&mut s);cursor.set(text(&page,"nextCursor").to_string());Ok(())
}
fn step(mut state:Signal<ClientState>,forward:bool){
    let mut s=state.write();reduce(&mut s,ClientAction::StepSearchMatch{forward});
    if let Some(hit)=s.search_matches.get(s.active_search_index) && let Some(el)=element::<web_sys::Element>(&format!("row-{}",hit.row_id)){el.scroll_into_view()}
}
#[component]
pub fn Timeline()->Element{
    let mut a=use_context::<App>();let mut state=use_signal(ClientState::default);let cursor=use_signal(String::new);let mut loading=use_signal(||false);let extras=use_signal(Vec::new);
    use_future(move ||async move{if let Err(e)=stream(a,state,cursor,extras).await{a.report(e)}});
    use_effect(move ||{
        if *a.find.read() && let Some(input)=element::<web_sys::HtmlInputElement>("search"){
            let _=input.focus();
        }
    });
    let s=state.read();let matches=s.search_matches.len();let selected=if matches==0{0}else{s.active_search_index+1};
    let empty=a.thread.read().is_empty();
    rsx!{
        if *a.find.read(){div{class:"tools find",role:"search",
            input{id:"search",aria_label:"Find in conversation",value:"{s.search_query}",oninput:move |e|{reduce(&mut state.write(),ClientAction::SetSearchQuery{query:e.value()});},onkeydown:move |e|if e.key()==Key::Enter{step(state,!e.modifiers().contains(Modifiers::SHIFT))}}
            output{"{selected}/{matches}"}button{onclick:move |_|step(state,false),"Previous"}button{onclick:move |_|step(state,true),"Next"}button{onclick:move |_|a.find.set(false),"Close"}
        }}
        section{id:"timeline",class:"scroll timeline",aria_label:"Conversation",tabindex:"0",
            if empty{div{class:"empty",h2{"Start a conversation"}p{"Choose a project, then write a message or preview a multi-thread plan."}}}
            if !cursor.read().is_empty(){button{disabled:loading(),onclick:move |_|async move{loading.set(true);if let Err(e)=earlier(a,state,cursor).await{a.report(e)}loading.set(false)},"Load earlier messages"}}
            for r in &s.timeline_rows{
                article{key:"{r.id}",id:"row-{r.id}",class:if *a.find.read() && s.search_matches.get(s.active_search_index).is_some_and(|h|h.row_id==r.id){"hit"},
                    strong{class:if r.role==TimelineRole::User{"user"},"{r.author_label}"}small{" {r.timestamp_label}"}
                    for block in &r.blocks{if let TimelineBlock::MarkdownText{text}=block{Rich{body:text.clone()}}}
                }
            }
            for item in extras.read().iter(){WorkItem{item:item.clone()}}
        }
    }
}
#[component]
fn WorkItem(item:Value)->Element{
    let a=use_context::<App>();let mut answer=use_signal(String::new);
    let id=item.get("requestId").unwrap_or(&item["id"]).clone();let kind=text(&item,"type");
    let request=if kind.is_empty(){text(&item,"kind")}else{kind};
    let title=match request{"subagent"=>a.tr(Msg::SubagentsPanelTitle),"todo_list"=>a.tr(Msg::TasksPanelTitle),_=>request};
    let operate=a.can("orchestration:operate");
    let respond=move |decision:&str,answers:Option<Value>|{
        let mut cmd=json!({"type":"runtime-request.respond","threadId":&*a.thread.peek(),"commandId":rpc::id(),"requestId":id});
        if let Some(v)=answers{cmd["answers"]=v}else{cmd["decision"]=json!(decision)}a.action("orchestration.dispatchCommand",cmd)
    };
    let accept=respond.clone();let decline=respond.clone();
    let data=serde_json::to_string_pretty(&item).unwrap_or_default();
    rsx!{article{details{summary{"{title} · {text(&item,\"status\")}"}pre{"{data}"}}
        if operate && !matches!(text(&item,"status"),"completed"|"resolved"|"cancelled"){
            if request.contains("approval") {button{onclick:move |_|accept("accept",None),"Approve once"}button{onclick:move |_|decline("decline",None),"Decline"}}
            if request.contains("user_input")||request=="user-input" {input{aria_label:"Answer",oninput:move |e|answer.set(e.value())}
                {let question=text(&item["questions"][0],"id").to_owned();rsx!{button{onclick:move |_|respond("",Some(json!({(question.clone()):answer()}))),"Answer"}}}}
        }
    }}
}
fn inline(line:&str)->Element{
    rsx!{for (i,part) in line.split('`').enumerate(){if i%2==1{code{"{part}"}}else{
        for (n,span) in part.split("**").enumerate(){if n%2==1{strong{"{span}"}}else{
            for (j,m) in span.split('$').enumerate(){if j%2==1{{crate::math::render(m)}}else{"{m}"}}
        }}
    }}}
}
fn diagram(source:&str)->Element{
    let edges:Vec<_>=source.lines().filter_map(|s|s.split_once("-->")).collect();let height=edges.len()*44+8;
    rsx!{svg{role:"img","aria-label":source,view_box:"0 0 480 {height}",width:"100%",
        for (i,(left,right)) in edges.iter().enumerate(){g{transform:"translate(0 {i*44})",fill:"currentColor",
            text{x:"10",y:"26","{left}"}path{d:"M195 21h82l-6 -5m6 5l-6 5",fill:"none",stroke:"currentColor"}text{x:"288",y:"26","{right}"}
        }}
    }}
}
#[component]
fn Rich(body:String)->Element{
    rsx!{for (i,part) in body.split("```").enumerate(){
        if i%2==1{{let (lang,code)=part.split_once('\n').unwrap_or(("",part));rsx!{
            if lang.trim()=="mermaid" && code.contains("-->"){ {diagram(code)} }else if lang.trim()=="math"{div{class:"equation",{crate::math::render(code)}}}else{
                pre{code{class:"language-{lang}",for token in code.split_inclusive(char::is_whitespace){if matches!(token.trim(),"fn"|"let"|"const"|"pub"|"return"|"def"|"async"|"function"|"impl"){b{"{token}"}}else{"{token}"}}}}
            }
        }}}else{
            for (n,section) in part.split("$$").enumerate(){
                if n%2==1{div{class:"equation",{crate::math::render(section)}}}
                else{for line in section.lines(){
                    if let Some(h)=line.strip_prefix("# ").or_else(||line.strip_prefix("## ")){h3{"{h}"}}
                    else{div{class:"line",{inline(line)}}}
                }}
            }
        }
    }}
}
