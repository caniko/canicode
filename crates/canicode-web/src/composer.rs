use crate::{app::*,drafts::{Input,Revision},locale::Msg,rpc::{self,Reply},source};
use canicode_protocol::composer_draft::{PROVIDER_SEND_TURN_MAX_FILE_BYTES,PROVIDER_SEND_TURN_MAX_IMAGE_BYTES};
use canicode_protocol::rpc::{is_valid_attachment_upload_relative_url,is_valid_asset_relative_url};
use dioxus::prelude::*;
use serde_json::{json,Value};
use t3_client::{actions::{resolve_composer_dispatch,ActiveTurnDefault,ComposerDispatchDecision},transport::HttpRequest};
use wasm_bindgen::{JsCast,prelude::*};
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(catch,js_name=canicodeDictate)]
    async fn dictate()->Result<JsValue,JsValue>;
}
#[derive(Default)]
pub struct Draft{
    prompt:String, files:Vec<Value>, pub saved:bool, revision:Revision,
    folded:bool,
    busy:Option<Revision>, held:bool, voice:bool, reading:bool,
}
impl Draft{
    pub fn restore(&mut self,prompt:String,files:Vec<Value>,revision:Revision){
        self.revision=revision;
        if self.prompt!=prompt || self.files!=files {
            self.folded=prompt.len()>=source::PASTE;self.prompt=prompt;self.files=files;
        }
        self.saved=true;
    }
    fn blocked(&self)->bool{self.held||self.voice||self.busy.is_some()||self.reading}
}
fn persist(mut a:App){
    let key=a.key();
    let mut d=a.draft.write();d.saved=false;d.revision=Revision::default();
    a.drafts.peek().send(Input::Edit(key,d.prompt.clone(),d.files.clone(),d.revision.clone()));
}
async fn upload(a:App,name:String,mime_type:String,bytes:Vec<u8>,pasted:bool)->Reply{
    let mime=mime_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
    let mime=if mime.is_empty(){"application/octet-stream"}else{mime.as_str()};
    let image=matches!(mime,"image/gif"|"image/jpeg"|"image/png"|"image/webp")
        && (1..=PROVIDER_SEND_TURN_MAX_IMAGE_BYTES).contains(&(bytes.len() as u64));
    let kind=if image{"image"}else{"file"};
    let mut input=json!({"type":kind,"name":name,"mimeType":mime,"sizeBytes":bytes.len()});
    let ticket=a.client().call("attachments.createUploadUrl",input.clone()).await?;
    let url=text(&ticket,"relativeUrl");
    if !is_valid_attachment_upload_relative_url(url){return Err("Invalid attachment upload URL".into())}
    let mut req=HttpRequest::post_json(url,bytes);req.headers[0].1=mime.to_owned();
    let body=rpc::fetch(req).await?;
    input["id"]=json!(rpc::id());input["attachmentId"]=ticket["attachmentId"].clone();input["environmentId"]=json!(&*a.env.peek());
    if pasted{input["source"]=json!({"_tag":"pasted-text"})}
    if !body.is_empty() && kind=="image"{input["uploadedDescriptor"]=serde_json::from_slice(&body).map_err(|e|e.to_string())?;}
    Ok(input)
}
fn descriptor(file:&Value)->Value{
    if let Some(v)=file.get("uploadedDescriptor"){return v.clone()}
    let mut data=json!({"type":file["type"],"id":file["attachmentId"],"mimeType":file["mimeType"],"sizeBytes":file["sizeBytes"],"name":file["name"]});
    if let Some(source)=file.get("source"){data["source"]=source.clone()}
    data
}
fn attach(mut a:App){
    let Some(input)=element::<web_sys::HtmlInputElement>("files") else{return};
    let Some(files)=input.files() else{return};
    let picked:Vec<_>=(0..files.length()).filter_map(|i|files.item(i)).collect();input.set_value("");
    let target=a.key();a.draft.write().reading=true;
    spawn(async move{
        for file in picked{
            if !(1.0..=PROVIDER_SEND_TURN_MAX_FILE_BYTES as f64).contains(&file.size()){
                a.report("Choose a non-empty file up to 50 MiB.");continue
            }
            let Ok(buf)=JsFuture::from(file.array_buffer()).await else {a.report("Cannot read selected file");break};
            let result=upload(a,file.name(),file.type_(),js_sys::Uint8Array::new(&buf).to_vec(),false).await;
            if target!=a.key(){return}
            match result{Ok(meta)=>{a.draft.write().files.push(meta);persist(a)},Err(e)=>a.report(e)}
        }
        if target==a.key(){a.draft.write().reading=false;}
    });
}
fn plan_file(f:&Value)->bool{
    let name=text(f,"name").to_ascii_lowercase();
    f["source"]["_tag"]=="pasted-text" || name.ends_with(".md") || name.ends_with(".txt")
}
pub async fn asset(a:App,resource:Value)->Result<String,String>{
    let data=a.client().call("assets.createUrl",json!({"resource":resource})).await?;
    let url=text(&data,"relativeUrl");
    if !is_valid_asset_relative_url(url){return Err("Invalid asset URL".into())}
    Ok(url.to_owned())
}
async fn read_plan(a:App,files:Vec<Value>)->Result<String,Msg>{
    let mut remaining=source::LIMIT;let mut parts=Vec::new();
    for f in files.iter().filter(|v|plan_file(v)){
        let size=f["sizeBytes"].as_u64().unwrap_or_default();
        if size>remaining as u64{return Err(Msg::PlanExceedsLimit)}
        let url=asset(a,json!({"_tag":"attachment","attachmentId":f["attachmentId"],"fileName":f["name"]})).await.map_err(|_|Msg::PlanInvalidUtf8)?;
        let bytes=rpc::fetch(HttpRequest::get(url)).await.map_err(|_|Msg::PlanInvalidUtf8)?;
        remaining=remaining.checked_sub(bytes.len()).ok_or(Msg::PlanExceedsLimit)?;
        parts.push((source::file_key(text(f,"id")),bytes));
    }
    source::resolve(&a.draft.peek().prompt,parts)
}
fn preview(mut a:App){
    if a.draft.peek().blocked() || a.project.peek().is_empty() || !a.thread.peek().is_empty(){return}
    let target=a.key();let rev=a.draft.peek().revision.clone();let files=a.draft.peek().files.clone();
    a.draft.write().reading=true;
    spawn(async move{
        let result=read_plan(a,files).await;
        if target!=a.key(){return}
        a.draft.write().reading=false;
        if !rev.same(&a.draft.peek().revision) || a.draft.peek().blocked() || *a.studio.peek(){return}
        match result{Ok(s)=>a.plans(Some(s)),Err(m)=>a.report(a.tr(m))}
    });
}
fn decision(a:App,alternate:bool)->ComposerDispatchDecision{
    let row=a.current();
    resolve_composer_dispatch(!row["activeRunId"].is_null(),alternate,ActiveTurnDefault::Steer,row["canSteer"]!=false)
}
async fn dispatch(a:App,mut prompt:String,mut files:Vec<Value>,mode:ComposerDispatchDecision)->Reply{
    let mut data=if a.thread.peek().is_empty(){
        let project=a.workspace();let model=&project["defaultModelSelection"];
        if model.is_null(){return Err("Choose a project model in Settings before sending.".into())}
        json!({"commandId":rpc::id(),"projectId":project["id"],"modelSelection":model,"runtimeMode":"approval-required","interactionMode":"default","workspaceStrategy":{"type":"root"},"title":prompt.trim().chars().take(72).collect::<String>().trim().to_owned(),"generateTitle":true,"creationSource":"web"})
    }else{
        let dispatch=match mode{
            ComposerDispatchDecision::Auto=>json!({"type":"start_immediately"}),
            ComposerDispatchDecision::Steer=>json!({"type":"steer_active","targetRunId":a.current()["activeRunId"]}),
            ComposerDispatchDecision::Queue=>json!({"type":"queue_after_active"}),
        };
        json!({"type":"message.dispatch","commandId":rpc::id(),"createdBy":"user","creationSource":"web","threadId":&*a.thread.peek(),"dispatchMode":dispatch})
    };
    if prompt.len()>=source::PASTE {
        files.push(upload(a,"Pasted text.txt".into(),"text/plain".into(),std::mem::take(&mut prompt).into_bytes(),true).await?);
    }
    let msg=json!({"messageId":rpc::id(),"text":prompt,"attachments":files.iter().map(descriptor).collect::<Vec<_>>()});
    if data["type"]=="message.dispatch"{
        for (k,v) in msg.as_object().unwrap(){data[k]=v.clone()}
        a.client().call("orchestration.dispatchCommand",data).await
    }else{
        if data["title"]==""{data["title"]=json!("New thread")}
        data["initialMessage"]=msg;a.client().call("orchestration.launchThread",data).await
    }
}
fn send(mut a:App,alternate:bool){
    let (prompt,files,rev)={let d=a.draft.peek();if d.blocked() || (d.prompt.trim().is_empty()&&d.files.is_empty()) || !a.can("orchestration:operate"){return}(d.prompt.clone(),d.files.clone(),d.revision.clone())};
    let key=a.key();let mode=decision(a,alternate);a.draft.write().busy=Some(rev.clone());
    // The workspace outlives the composer when navigating to a peer or plan.
    dioxus::core::Runtime::current().spawn(a.draft.origin_scope(),async move{
        if a.key()!=key || !a.peer.peek().is_empty(){return}
        let result=dispatch(a,prompt,files,mode).await;
        if result.is_ok(){a.drafts.peek().send(Input::Sent(key.clone(),rev.clone()))}
        if a.key()!=key || !a.draft.peek().busy.as_ref().is_some_and(|busy| busy.same(&rev)){return}
        a.draft.write().busy=None;
        match result{
            Ok(v) if rev.same(&a.draft.peek().revision)=>{
                a.draft.set(Draft::default());
                if let Some(id)=v["threadId"].as_str(){let project=a.project.peek().clone();a.select(String::new(),project,id.to_owned(),true)}
            },Err(e)=>a.report(e),_=>()
        }
    });
}
#[component]
pub fn Composer()->Element{
    let mut a=use_context::<App>();let d=a.draft.read();let label=a.tr(Msg::PreviewMultiThreadPlan);
    // Let the browser cancel clicks dragged off Send. Capturing the pointer
    // would retarget that release to Send and dispatch an unwanted turn.
    let release=use_hook(move ||{
        let release=Closure::<dyn FnMut()>::new(move ||{
            if a.draft.peek().held{a.draft.write().held=false}
        });
        for event in ["pointerup","pointercancel","blur"]{
            let _=window().add_event_listener_with_callback(event,release.as_ref().unchecked_ref());
        }
        std::rc::Rc::new(release)
    });
    use_drop(move ||{
        for event in ["pointerup","pointercancel","blur"]{
            let _=window().remove_event_listener_with_callback(event,release.as_ref().as_ref().unchecked_ref());
        }
    });
    let disabled=d.blocked()||a.project.read().is_empty()||(!source::has_text(&d.prompt)&&!d.files.iter().any(plan_file));
    let busy=d.busy.is_some();
    let send_disabled=busy||d.voice||d.reading||!a.can("orchestration:operate")||a.project.read().is_empty()||(d.prompt.trim().is_empty()&&d.files.is_empty());
    let action=match decision(a,false){ComposerDispatchDecision::Auto=>"Send",ComposerDispatchDecision::Queue=>"Queue",ComposerDispatchDecision::Steer=>"Steer"};
    rsx!{section{class:"composer",aria_label:"Compose",
        if d.folded {
            button{disabled:busy,onclick:move |_|a.draft.write().folded=false,"Pasted text · {d.prompt.len()} bytes · Edit"}
            button{disabled:busy,onclick:move |_|{
                {let mut d=a.draft.write();d.prompt.clear();d.folded=false}persist(a)
            },"Remove pasted text"}
        }
        for (idx,file) in d.files.iter().enumerate(){
            button{disabled:busy,onclick:move |_|{a.draft.write().files.remove(idx);persist(a)},"{text(file,\"name\")} ×"}
        }
        textarea{id:"composer",placeholder:"Ask about this project…",aria_label:"Message",value:if d.folded{""}else{d.prompt.as_str()},"data-saved":d.saved.to_string(),readonly:busy,
            onpaste:move |e|{
                if let Some(event)=e.downcast::<web_sys::Event>().and_then(|v|v.dyn_ref::<web_sys::ClipboardEvent>())
                    && let Some(data)=event.clipboard_data()
                    && let Ok(s)=data.get_data("text/plain")
                    && s.len()>=source::PASTE && a.draft.peek().prompt.is_empty() && !a.draft.peek().blocked()
                {
                    e.prevent_default();
                    {let mut d=a.draft.write();d.prompt=s;d.folded=true}
                    persist(a);
                }
            },
            oninput:move |e|{
                {let mut d=a.draft.write();if d.folded{d.prompt.push('\n');d.prompt.push_str(&e.value());d.folded=false}else{d.prompt=e.value()}}
                persist(a)
            },
            onkeydown:move |e|{if e.key()==Key::Enter && !e.is_composing() && !e.modifiers().contains(Modifiers::SHIFT){e.prevent_default();send(a,e.modifiers().contains(Modifiers::ALT))}}
        }
        div{class:"tools",
            input{id:"files",aria_label:"Attach files",r#type:"file",multiple:true,hidden:true,onchange:move |_|attach(a)}
            button{disabled:d.blocked(),onclick:move |_|{if let Some(el)=element::<web_sys::HtmlInputElement>("files"){el.click()}},"Attach"}
            button{disabled:d.blocked(),onclick:move |_|{
                let key=a.key();a.draft.write().voice=true;
                spawn(async move{let result=dictate().await;if a.key()!=key{return}a.draft.write().voice=false;
                    if let Ok(v)=result{a.draft.write().prompt.push_str(&v.as_string().unwrap_or_default());persist(a)}else{a.report("Local dictation unavailable. Check your browser's speech language pack and microphone permission.")}});
            },if d.voice{"Listening…"}else{"Dictate"}}
            if action=="Steer"{button{disabled:send_disabled,onclick:move |_|send(a,true),"Queue"}}
            if a.thread.read().is_empty(){
                span{class:"preview",role:"group",tabindex:if disabled{"0"}else{"-1"},title:label,aria_label:label,
                    button{id:"preview-plan",disabled,onclick:move |_|preview(a),"{label}"}}
            }
            button{id:"send",class:"primary",disabled:send_disabled,
                onpointerdown:move |_|a.draft.write().held=true,
                onpointerup:move |_|a.draft.write().held=false,
                onkeydown:move |e|{if e.key()==Key::Character(" ".into()){a.draft.write().held=true}},onkeyup:move |_|a.draft.write().held=false,onblur:move |_|a.draft.write().held=false,
                onclick:move |e|send(a,e.modifiers().contains(Modifiers::ALT)),"{action}"}
        }
    }}
}
