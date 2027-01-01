use crate::{app::*,lazy_vt::LazyGhosttyVt,rpc::{self,Rpc}};
use canicode_protocol::rpc::{TERMINAL_WRITE_MAX_LENGTH as MAX,TERMINAL_BRACKETED_PASTE_START as START,TERMINAL_BRACKETED_PASTE_END as END};
use dioxus::prelude::*;
use serde_json::json;
use t3_terminal::KeyAction;
use wasm_bindgen::JsCast;

struct Write{data:String,reply:bool,pid:Option<u64>}
async fn send(client:&Rpc,thread:&str,input:Write)->Result<(),String>{
    let mut payload=json!({"threadId":thread,"terminalId":"default"});
    if input.reply{payload["reply"]=json!(true)}
    if let Some(pid)=input.pid{payload["expectedPid"]=json!(pid)}
    let mut data=input.data.as_str();let split=data.len()>MAX;
    let bracketed=data.starts_with(START)&&data.ends_with(END);
    let phase=if bracketed{"bracketedPaste"}else{"plainWrite"};let mut first=true;
    while !data.is_empty(){
        let len=data.floor_char_boundary(MAX.min(data.len()));let (chunk,tail)=data.split_at(len);
        if split{payload[phase]=json!(if first{"start"}else if tail.is_empty(){"end"}else{"continue"})}
        payload["data"]=json!(chunk);
        if let Err(e)=client.call("terminal.write",payload.take()).await{
            if split{
                let mut abort=json!({"threadId":thread,"terminalId":"default","data":if bracketed{END}else{""},(phase):"abort"});
                if let Some(pid)=input.pid{abort["expectedPid"]=json!(pid)}
                client.call("terminal.write",abort).await?;
            }
            return Err(e)
        }
        first=false;data=tail;
        if !data.is_empty(){payload=json!({"threadId":thread,"terminalId":"default"});if let Some(pid)=input.pid{payload["expectedPid"]=json!(pid)}}
    }Ok(())
}
#[derive(Clone,Copy)]
struct Pty{output:Signal<String>,pid:Signal<Option<u64>>,bracketed:Signal<bool>,ready:Signal<bool>,tx:Signal<rpc::Sender<Write>>}
impl Pty{
    fn write(self,data:String,reply:bool){if !data.is_empty(){self.tx.peek().send(Write{data,reply,pid:*self.pid.peek()})}}
    async fn attach(mut self,a:App)->Result<(),String>{
        let vt=LazyGhosttyVt::load_and_spawn(88,24).await?;
        let mut sequence=None;
        let thread=a.current();
        let request=json!({"threadId":&*a.thread.peek(),"terminalId":"default","cwd":a.cwd(&thread),"worktreePath":thread["worktreePath"],"cols":88,"rows":24,"resume":true});
        let mut stream=a.client().subscribe("terminal.attach",request);
        while let Some(v)=stream.next().await{
            let event=v?;
            match text(&event,"type"){
                "snapshot"|"restarted"=>{
                    let snap=&event["snapshot"];sequence=snap["sequence"].as_u64();self.pid.set(snap["pid"].as_u64());
                    vt.reset_and_write(text(snap,"history").as_bytes())?;self.ready.set(true);
                },
                "output"=>{
                    let next=event["sequence"].as_u64();if next.is_some() && next<=sequence{continue}sequence=next;
                    vt.write(text(&event,"data").as_bytes())?;
                    for bytes in vt.take_replies(){self.write(String::from_utf8(bytes).map_err(|e|e.to_string())?,true)}
                },
                "cleared"=>vt.reset_and_write(&[])?,"exited"|"closed"=>break,
                "error"=>return Err(text(&event,"message").into()),_=>continue,
            }
            self.bracketed.set(vt.bracketed()?);
            self.output.set(vt.snapshot_lines()?.join("\n"));
        }Ok(())
    }
}
fn key(event:&KeyboardEvent)->Option<String>{
    if event.is_composing(){return None}
    let action=if event.is_auto_repeating(){KeyAction::Repeat}else{KeyAction::Press};
    match (action,event.key()){
        (_,Key::Character(c)) if event.modifiers().contains(Modifiers::CONTROL) && c.len()==1=>Some(char::from(c.as_bytes()[0]&31).to_string()),
        (_,key)=>Some(match key{Key::Enter=>"\r",Key::Escape=>"\x1b",Key::Backspace=>"\x7f",Key::ArrowUp=>"\x1b[A",Key::ArrowDown=>"\x1b[B",Key::ArrowLeft=>"\x1b[D",Key::ArrowRight=>"\x1b[C",Key::Home=>"\x1b[H",Key::End=>"\x1b[F",Key::Delete=>"\x1b[3~",_=>return None}.into())
    }
}
#[component]
pub fn Terminal()->Element{
    let a=use_context::<App>();let (tx,rx)=use_hook(||{let (tx,rx)=rpc::channel();(tx,std::rc::Rc::new(std::cell::RefCell::new(Some(rx))))});
    let mut p=Pty{tx:use_signal(||tx),output:use_signal(String::new),pid:use_signal(||None),bracketed:use_signal(||false),ready:use_signal(||false)};
    use_future(move ||{let mut queue=rx.borrow_mut().take().unwrap();async move{
        let thread=a.thread.peek().clone();let client=a.client();
        while let Some(input)=queue.recv().await{if let Err(e)=send(&client,&thread,input).await{p.output.write().push_str(&format!("\n{e}"));}}
    }});
    use_future(move ||async move{if let Err(e)=p.attach(a).await{p.output.set(e)}p.ready.set(false)});
    rsx!{
        pre{class:"screen",role:"log",aria_label:"Terminal output","{p.output}"}
        textarea{id:"pty",rows:"1",aria_label:"Terminal input",disabled:!*p.ready.read(),spellcheck:"false",
            onkeydown:move |e|{if let Some(data)=key(&e){e.prevent_default();e.stop_propagation();p.write(data,false)}},
            oninput:move |e|{p.write(e.value(),false);if let Some(el)=element::<web_sys::HtmlTextAreaElement>("pty"){el.set_value("")}},
            onpaste:move |e|{
                if let Some(event)=e.downcast::<web_sys::Event>().and_then(|e|e.dyn_ref::<web_sys::ClipboardEvent>()) && let Some(data)=event.clipboard_data() && let Ok(s)=data.get_data("text/plain"){
                    e.prevent_default();p.write(if *p.bracketed.peek(){format!("{START}{}{END}",s.replace('\x1b',""))}else{s},false)
                }
            }
        }
        for (label,method) in [("Clear","terminal.clear"),("Restart","terminal.restart"),("End session","terminal.close")]{button{onclick:move |_|a.action(method,json!({"threadId":&*a.thread.peek(),"terminalId":"default"})),"{label}"}}
    }
}
