use crate::{composer::{Composer,Draft}, drafts::{self,Input,Output}, indexeddb_cache::IndexedDbCacheStore, locale::{self,Msg}, panels::Panel,plans::Studio,rpc::{self,Rpc},timeline::Timeline};
use canicode_protocol::{environment::ROUTE_ENVIRONMENT_DESCRIPTOR,primitives::EnvironmentId};
use dioxus::prelude::*;
use serde_json::{Value,json};
use t3_client::{cache_store::{CacheScope,CacheStore,CacheWriteOp},transport::HttpRequest};
use wasm_bindgen::{JsCast,prelude::*};

#[wasm_bindgen]
pub fn mount(){console_error_panic_hook::set_once();dioxus::launch(Root);}
pub fn window()->web_sys::Window{web_sys::window().unwrap()}
pub fn element<T:JsCast>(id:&str)->Option<T>{window().document()?.get_element_by_id(id)?.dyn_into().ok()}
pub fn text<'a>(v:&'a Value,k:&str)->&'a str{v[k].as_str().unwrap_or_default()}
pub fn list(v:&Value)->&[Value]{v.as_array().map(Vec::as_slice).unwrap_or_default()}
pub fn encode(s:&str)->String{js_sys::encode_uri_component(s).into()}
fn storage(key:&str)->Option<String>{window().local_storage().ok()??.get_item(key).ok()?}
pub fn save(key:&str,v:&str){if let Ok(Some(s))=window().local_storage(){let _=s.set_item(key,v);}}
fn route()->Vec<String>{
    window().location().pathname().unwrap_or_default().split('/').filter(|s|!s.is_empty()).filter_map(|s|js_sys::decode_uri_component(s).ok().map(String::from)).collect()
}
fn navigate(url:&str){let _=window().history().and_then(|h|h.push_state_with_url(&JsValue::NULL,"",Some(url)));}

#[derive(Clone,Copy)]
pub struct App {
    pub rpc:Signal<Rpc>, pub env:Signal<String>, pub peer:Signal<String>, pub scopes:Signal<Value>,
    pub config:Signal<Value>, pub projects:Signal<Vec<Value>>,pub threads:Signal<Vec<Value>>,
    pub project:Signal<String>,pub thread:Signal<String>,pub panel:Signal<String>,pub error:Signal<String>,
    pub drafts:Signal<rpc::Sender<Input>>, pub draft:Signal<Draft>, pub locale:Signal<usize>,
    pub plan:Signal<String>, pub studio:Signal<bool>,pub light:Signal<bool>,pub find:Signal<bool>,pub menu:Signal<bool>,
}
impl App {
    fn studio(self)->bool{*self.studio.read()}
    fn light(self)->bool{*self.light.read()}
    fn menu(self)->bool{*self.menu.read()}
    pub fn client(self)->Rpc{self.rpc.peek().clone()}
    pub fn can(self,scope:&str)->bool{self.peer.read().is_empty() && list(&self.scopes.read()).iter().any(|v|v==scope)}
    pub fn flag(self,key:&str)->bool{self.config.read()[key]==true}
    pub fn tr(self,key:Msg)->&'static str{key.text(*self.locale.read())}
    pub fn current(self)->Value{self.threads.read().iter().find(|t|t["id"]==*self.thread.read()).cloned().unwrap_or_default()}
    pub fn workspace(self)->Value{self.projects.read().iter().find(|p|p["id"]==*self.project.read()).cloned().unwrap_or_default()}
    pub(crate) fn cwd(self,thread:&Value)->String{
        thread["worktreePath"].as_str().filter(|path|!path.trim().is_empty())
            .map(str::to_owned).unwrap_or_else(||text(&self.workspace(),"workspaceRoot").to_owned())
    }
    pub fn key(self)->drafts::Target {
        let id=self.thread.peek();
        if id.is_empty(){drafts::Target::Project(self.project.peek().clone())}
        else{drafts::Target::Thread(id.clone())}
    }
    pub fn select(mut self,peer:String,project:String,thread:String,push:bool){
        self.menu.set(false);self.studio.set(false);self.panel.set(String::new());self.find.set(false);
        if push {let home=self.env.peek();let env=if peer.is_empty(){home.as_str()}else{&peer};
            navigate(&if thread.is_empty(){format!("/{}/new/{}",encode(env),encode(&project))}else{format!("/{}/{}",encode(env),encode(&thread))});}
        if *self.thread.peek()==thread && *self.peer.peek()==peer && *self.project.peek()==project && !project.is_empty(){return}
        if *self.project.peek()!=project {self.plan.set(String::new())}
        self.peer.set(peer); self.thread.set(thread);self.project.set(project);self.draft.set(Draft::default());
        if self.peer.peek().is_empty(){self.drafts.peek().send(Input::Select(self.key()));}
    }
    fn plan_url(self,project:&str)->String{
        format!("/execution-plans?env={}&project={}",encode(&self.env.peek()),encode(project))
    }
    pub fn plans(mut self,source:Option<String>){
        if !self.peer.peek().is_empty() || self.project.peek().is_empty(){return}
        let url=self.plan_url(&self.project.peek());
        // The Dioxus workspace survives navigation. Keep the import in memory,
        // never in a URL, a history state object or a browser storage entry.
        if let Some(source)=source{self.plan.set(source)}
        self.menu.set(false);self.panel.set(String::new());self.studio.set(true);
        navigate(&url);
    }
    fn restore_route(mut self){
        let path=route();
        let studio=path.first().is_some_and(|s|s=="execution-plans");
        let mut thread=path.get(1).cloned().unwrap_or_default();
        let mut project=String::new();
        if thread=="new" && path.len()==3 {thread.clear();project=path[2].clone()}
        if studio && let Ok(query)=web_sys::UrlSearchParams::new_with_str(&window().location().search().unwrap_or_default()){
            project=query.get("project").unwrap_or_default();
            if query.get("env").is_some_and(|env|env!=*self.env.peek())
                || (!project.is_empty() && !self.projects.peek().iter().any(|p|p["id"]==project)){
                self.studio.set(false);
                self.report("This plan belongs to a different environment or an unavailable project.");
                return
            }
        }
        let peer=path.first().filter(|s|!studio && !thread.is_empty() && **s!=*self.env.peek()).cloned().unwrap_or_default();
        if !thread.is_empty() && peer.is_empty() && let Some(row)=self.threads.peek().iter().find(|r|r["id"]==thread){project=text(row,"projectId").to_owned();}
        if !self.projects.peek().iter().any(|p|p["id"]==project){project=self.projects.peek().first().map(|p|text(p,"id").to_owned()).unwrap_or_default()}
        self.select(peer,project,thread,false);self.studio.set(studio);
    }
    pub fn report(mut self,error:impl ToString){self.error.set(error.to_string())}
    pub fn action(self,method:&'static str,payload:Value){spawn(async move{if let Err(e)=self.client().call(method,payload).await{self.report(e)}});}
}

fn pairing_token()->String{
    let loc=window().location();
    for params in [loc.hash(),loc.search()].into_iter().flatten(){
        if let Ok(p)=web_sys::UrlSearchParams::new_with_str(params.trim_start_matches('#')) && let Some(token)=p.get("token"){
            let _=window().history().and_then(|h|h.replace_state_with_url(&JsValue::NULL,"",Some(&loc.pathname()?)));return token
        }
    } String::new()
}
#[component]
fn Root()->Element{
    let mut credential=use_signal(pairing_token);
    let mut error=use_signal(String::new);
    let mut session=use_signal(||None::<(String,Value,Rpc)>);
    let mut pairing=use_signal(||false);
    let mut login=use_resource(move ||async move{
        error.set(String::new());pairing.set(false);
        let result=async {
            let secret=credential.peek().trim().to_owned();
            if !secret.is_empty(){credential.set(String::new());rpc::http(HttpRequest::post_json("/api/auth/browser-session",json!({"credential":secret}).to_string().into_bytes())).await?;}
            let auth=rpc::http(HttpRequest::get("/api/auth/session")).await?;
            if auth["authenticated"]!=true {pairing.set(true);return Ok(())}
            let descriptor=rpc::http(HttpRequest::get(ROUTE_ENVIRONMENT_DESCRIPTOR)).await?;
            let env:EnvironmentId=serde_json::from_value(descriptor["environmentId"].clone()).map_err(|e|format!("Invalid environment: {e}"))?;
            let scopes=auth.get("permissions").unwrap_or(&auth["scopes"]).clone();
            rpc::connect(move |rpc|session.set(Some((env.as_str().to_owned(),scopes,rpc)))).await
        }.await;
        if let Err(e)=result {error.set(e);if session.peek().is_none(){pairing.set(true)}}
    });
    let ready=session.read();
    rsx!{
        if !error.read().is_empty(){div{class:"alert",role:"alert","{error}" button{onclick:move |_|{session.set(None);login.restart()},"Reconnect"}}}
        if let Some((env,scopes,rpc))=ready.as_ref(){
            {workspace(env.clone(),scopes.clone(),rpc.clone())}
        }else if pairing(){
            main{class:"pair",h1{"Connect to Canicode"} p{"Paste a pairing code from this environment."}
                form{onsubmit:move |e|{e.prevent_default();login.restart()},
                    label{r#for:"credential","Pairing code"}
                    input{id:"credential",r#type:"password",autocomplete:"off",required:true,oninput:move |e|credential.set(e.value())}
                    button{id:"pair",class:"primary",r#type:"submit","Connect"}
                }
            }
        }else{main{class:"pair",role:"status","Connecting…"}}
    }
}

fn workspace(env:String,scopes:Value,rpc:Rpc)->Element{
    rsx!{Workspace{initial:Initial(env,scopes,rpc)}}
}
#[derive(Clone)]
struct Initial(String,Value,Rpc);
impl PartialEq for Initial{fn eq(&self,other:&Self)->bool{self.0==other.0 && self.1==other.1 && self.2.same(&other.2)}}

#[component]
fn Workspace(initial:Initial)->Element{
    let Initial(env,scopes,rpc)=initial;
    let (out,rx)=use_hook(||{let (tx,rx)=rpc::channel();(tx,std::rc::Rc::new(std::cell::RefCell::new(Some(rx))))});
    let mut a=App{
        rpc:use_signal(||rpc),env:use_signal(||env),peer:use_signal(String::new),
        scopes:use_signal(||scopes),config:use_signal(Value::default),
        projects:use_signal(Vec::new),threads:use_signal(Vec::new),
        project:use_signal(String::new),thread:use_signal(String::new),
        panel:use_signal(String::new),error:use_signal(String::new),
        drafts:use_signal(||out),draft:use_signal(Draft::default),
        locale:use_signal(||locale::resolve(&storage("language").or_else(||window().navigator().language()).unwrap_or_default())),
        plan:use_signal(String::new),studio:use_signal(||false),
        light:use_signal(||storage("theme").as_deref()==Some("light")),
        find:use_signal(||false),menu:use_signal(||false),
    };
    use_context_provider(||a);
    use_future(move ||{let input=rx.borrow_mut().take().unwrap();async move{
        let env=EnvironmentId::new(a.env.peek().clone()).unwrap();
        drafts::run(env,a.can("orchestration:operate"),input,move |output|match output{
            Output::Restore(k,p,files,rev) if k==a.key() && a.peer.peek().is_empty()=>{a.draft.write().restore(p,files,rev)},
            Output::Retry(ms)=>{
                let tx=a.drafts.peek().clone();
                let retry=Closure::once_into_js(move ||tx.send(Input::Retry));
                if window().set_timeout_with_callback_and_timeout_and_arguments_0(retry.unchecked_ref(),ms).is_err(){
                    a.report("Could not schedule draft sync");
                }
            },
            Output::Saved(k) if k==a.key()=>a.draft.write().saved=true,
            Output::Sync(n,v)=>{spawn(async move{let result=a.client().call("composerDrafts.sync",v).await;a.drafts.peek().send(Input::Ack(n,result))});},
            Output::Error(e)=>a.report(e),_=>()
        }).await
    }});
    use_future(move ||async move{
        if a.can("orchestration:read"){
            let mut s=a.client().subscribe("composerDrafts.subscribe",json!({}));
            while let Some(Ok(v))=s.next().await {if !v.is_null(){a.drafts.peek().send(Input::Remote(v))}}
        }
    });
    use_future(move ||async move{match a.client().call("server.getConfig",json!({})).await{Ok(v)=>a.config.set(v),Err(e)=>a.report(e)}});
    use_future(move ||async move{if let Err(e)=shell(a).await{a.report(e)}});
    use_hook(move ||{
        let back=Closure::<dyn FnMut()>::new(move ||a.restore_route());
        window().set_onpopstate(Some(back.as_ref().unchecked_ref()));std::rc::Rc::new(back)
    });
    use_hook(move ||{
        let shortcuts=Closure::<dyn FnMut(web_sys::KeyboardEvent)>::new(move |e:web_sys::KeyboardEvent|{
            if e.is_composing() || !(e.ctrl_key() || e.meta_key()) { return }
            match e.key().as_str(){
                "f" if !a.studio() && a.panel.peek().is_empty()=>{
                    e.prevent_default();
                    a.find.set(true);
                    if let Some(el)=element::<web_sys::HtmlElement>("search"){let _=el.focus();}
                },
                "k"=>{e.prevent_default();a.panel.set("Commands".into())},
                ","=>{e.prevent_default();a.panel.set("Settings".into())},
                "`" if !a.thread.peek().is_empty() && a.can("terminal:operate")=>{
                    e.prevent_default();a.panel.set("Terminal".into())
                },
                _=>()
            }
        });
        window().set_onkeydown(Some(shortcuts.as_ref().unchecked_ref()));
        std::rc::Rc::new(shortcuts)
    });
    use_drop(||{window().set_onpopstate(None);window().set_onkeydown(None)});
    let theme=use_hook(t3_client::theme::default_dark_theme);
    let dark=format!("--bg:{};--ink:{};--line:{};--surface:{};",theme.colors.canvas,theme.colors.text,theme.colors.border,theme.colors.surface);
    let active=a.current();let title=if a.studio(){a.tr(Msg::ExecutionPlanTitle)}else if a.thread.read().is_empty(){"New thread"}else{active["title"].as_str().unwrap_or("Thread")};
    let key=format!("{}:{}",a.peer.read(),a.thread.read());
    let panel=a.panel.read().clone();
    rsx!{div{class:"shell",class:if a.light(){"light"},style:if !a.light(){dark},
        onkeydown:move |e|{
            if e.key()==Key::Escape {
                a.menu.set(false);a.find.set(false);a.panel.set(String::new());
            }
        },
        Sidebar{}
        main{
            header{button{class:"mobile",onclick:move |_|a.menu.toggle(),"Threads"} h1{"{title}"}
                if !a.studio(){button{onclick:move |_|a.find.toggle(),"Find"}}
                if a.peer.read().is_empty(){button{onclick:move |_|a.panel.set("Work".into()),"Work"}
                    button{id:"terminal",disabled:a.thread.read().is_empty()||!a.can("terminal:operate"),onclick:move |_|a.panel.set("Terminal".into()),"Terminal"}}
                button{title:"Commands (Ctrl+K)",onclick:move |_|a.panel.set("Commands".into()),"Ctrl K"}
            }
            if !a.error.read().is_empty(){div{class:"alert",role:"alert","{a.error}" button{onclick:move |_|a.error.set(String::new()),"Dismiss"}}}
            if a.studio(){Studio{key:"{a.project}"}}else{
                Timeline{key:"{key}"}
                if a.peer.read().is_empty(){Composer{}}else{p{"Linked environment · read only"}}
            }
        }
        if !panel.is_empty(){Panel{key:"{panel}",name:panel.clone()}}
    }}
}

#[component]
fn Sidebar()->Element{
    let mut a=use_context::<App>();let mut filter=use_signal(String::new);
    let q=filter.read().to_lowercase();
    rsx!{nav{class:if a.menu(){"open"},aria_label:"Workspace",
        h2{"Canicode"}button{class:"env",onclick:move |_|a.panel.set("Environments".into()),"{a.env} ↗"}
        button{id:"new-thread",class:"primary",onclick:move |_|{let project=a.project.peek().clone();a.select(String::new(),project,String::new(),true)},"+ New thread"}
        button{disabled:!a.peer.read().is_empty()||a.project.read().is_empty(),onclick:move |_|a.plans(None),"{a.tr(Msg::ExecutionPlansNav)}"}
        input{aria_label:"Filter threads",placeholder:"Filter threads",oninput:move |e|filter.set(e.value())}
        div{class:"scroll rail",
            for project in a.projects.read().iter(){
                {let pid=text(project,"id").to_owned();let p=pid.clone();let name=text(project,"title");
                rsx!{button{class:"project",onclick:move |_|a.select(String::new(),p.clone(),String::new(),true),"{name}"}
                    for row in a.threads.read().iter().filter(|v|v["projectId"]==pid && text(v,"title").to_lowercase().contains(&q)){
                        {let id=text(row,"id").to_owned();let t=id.clone();let p=pid.clone();let title=text(row,"title");
                        rsx!{button{key:"{id}",id:"thread-{id}",class:if *a.thread.read()==id && a.peer.read().is_empty(){"selected"},title:"{title}",onclick:move |_|a.select(String::new(),p.clone(),t.clone(),true),
                            if !row["activeRunId"].is_null(){span{class:"active","Running · "}}"{title}"}}}
                    }
                }}
            }
        }
        button{onclick:move |_|a.panel.set("Settings".into()),"Settings"}
    }}
}
async fn shell(mut a:App)->Result<(),String>{
    let store=IndexedDbCacheStore::default();let scope=CacheScope::Environment(EnvironmentId::new(a.env.peek().clone())?);
    let mut stream=a.client().subscribe("orchestration.subscribeShell",json!({"requestCompletionMarker":true}));
    let mut hydrated=false;
    if let Ok(entries)=store.load_scope(&scope).await && let Some(entry)=entries.iter().find(|e|e.key=="catalog") && let Ok((projects,threads))=serde_json::from_slice(&entry.value){
        a.projects.set(projects);a.threads.set(threads);a.restore_route();hydrated=true;
    }
    while let Some(msg)=stream.next().await{
        let mut msg=msg?;
        match text(&msg,"kind"){
            "snapshot"=>{
                let snapshot=&mut msg["snapshot"];
                a.projects.set(serde_json::from_value(snapshot["projects"].take()).map_err(|e|e.to_string())?);
                a.threads.set(serde_json::from_value(snapshot["threads"].take()).map_err(|e|e.to_string())?);
                if !hydrated || a.project.peek().is_empty() {a.restore_route();hydrated=true;}
                else if !a.thread.peek().is_empty() && a.peer.peek().is_empty() {
                    let active=a.current();
                    if let Some(project)=active["projectId"].as_str() && *a.project.peek()!=project {
                        a.project.set(project.to_owned());
                    }
                }
            },
            "thread.updated"|"thread.removed"|"project.updated"|"project.removed"=>{
                let thread=text(&msg,"kind").starts_with("thread");let field=if thread{"thread"}else{"project"};
                let row=msg[field].take();let id=row.get("id").unwrap_or(&msg[format!("{field}Id")]);
                let mut rows=if thread{a.threads}else{a.projects};
                rows.write().retain(|v|&v["id"]!=id);
                if !row.is_null() && msg["location"]!="archive"{rows.write().insert(0,row)}
            },
            "snapshot-required"=>{stream=a.client().subscribe("orchestration.subscribeShell",json!({}));continue},_=>continue
        }
        let value=serde_json::to_vec(&(&*a.projects.peek(),&*a.threads.peek())).map_err(|e|e.to_string())?;
        let op=CacheWriteOp::Put{scope:scope.clone(),key:"catalog".into(),value,updated_at_ms:js_sys::Date::now() as u64};
        if store.enqueue_write(op).await.is_ok() && let Err(e)=store.flush().await{a.report(e)}
    }
    Ok(())
}
