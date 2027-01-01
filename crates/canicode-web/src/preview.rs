use crate::{app::*, rpc};
use dioxus::prelude::*;
use serde_json::{Value, json};
use std::rc::Rc;
use t3_client::{transport::{Transport, WebSocketConnectRequest, WebSocketMessage, WebSocketPurpose}, wasm_transport::WasmTransport};
use web_sys::{Blob, BlobPropertyBag, Url};

#[component]
pub fn Browser()->Element {
    let a=use_context::<App>();
    let mut address=use_signal(String::new);
    let mut selected=use_signal(String::new);
    let mut tabs=use_signal(Vec::<Value>::new);
    let mut error=use_signal(String::new);
    let mut refresh=use_resource(move || async move {
        let request=json!({"threadId":&*a.thread.peek()});
        match a.client().call("preview.list",request).await {
            Ok(v)=>tabs.set(list(&v["sessions"]).to_vec()),
            Err(e)=>error.set(e),
        }
    });
    rsx!{
        form{onsubmit:move |event|async move{
            event.prevent_default();
            let request=json!({"threadId":&*a.thread.peek(),"url":address(),"runtime":"server"});
            match a.client().call("preview.open",request).await {
                Ok(v)=>{selected.set(text(&v,"tabId").to_owned());error.set(String::new());refresh.restart()},
                Err(e)=>error.set(e),
            }
        },
            input{aria_label:"Preview URL",r#type:"url",required:true,placeholder:"https://…",oninput:move |e|address.set(e.value())}
            button{r#type:"submit","Open preview"}
        }
        if !error.read().is_empty(){p{role:"alert","{error}"}}
        for tab in tabs.read().iter(){
            {let id=text(tab,"tabId").to_owned();let label=tab["navStatus"]["title"].as_str().unwrap_or(&id).to_owned();rsx!{
                button{onclick:move |_|selected.set(id.clone()),"{label}"}
            }}
        }
        if !selected.read().is_empty(){
            button{onclick:move |_|async move{
                let tab=selected();
                let request=json!({"threadId":&*a.thread.peek(),"tabId":tab});
                match a.client().call("preview.close",request).await{
                    Ok(_)=>{if *selected.peek()==tab{selected.set(String::new())}refresh.restart()},
                    Err(e)=>error.set(e),
                }
            },"Close tab"}
            {rsx!{Viewer{key:"{selected}",tab:selected()}}}
        }
    }
}

struct Frame(String);
impl Drop for Frame {
    fn drop(&mut self){let _=Url::revoke_object_url(&self.0);}
}

#[derive(Clone, Copy)]
struct Screen {
    frame:Signal<Option<Frame>>,
    control:Signal<Value>,
    size:Signal<(f64,f64)>,
    input:Signal<rpc::Sender<Value>>,
}
impl Screen {
    fn click(self,event:MouseEvent){
        let Some(el)=element::<web_sys::HtmlElement>("preview-frame") else{return};
        let (w,h)=*self.size.peek();
        if w==0. || h==0. || self.control.peek()["controller"]!="you" {return}
        let pos=event.element_coordinates();
        let x=pos.x*w/f64::from(el.client_width().max(1));
        let y=pos.y*h/f64::from(el.client_height().max(1));
        for (action,buttons) in [("down",1),("up",0)] {
            self.input.peek().send(json!({"type":"mouse","action":action,"x":x,"y":y,"button":"left","buttons":buttons,"clickCount":1,"modifiers":0}));
        }
    }
    async fn stream(mut self,thread:String,tab:String,mut input:rpc::Receiver<Value>)->Result<(),String>{
        let url=format!("/api/preview-stream/ws?threadId={}&tabId={}&maxWidth=1280&maxHeight=900",encode(&thread),encode(&tab));
        let request=WebSocketConnectRequest::new(url).with_purpose(WebSocketPurpose::Media);
        let transport=WasmTransport::from_browser_origin().map_err(|e|e.to_string())?;
        let mut ws=transport.open_websocket(request).await.map_err(|e|e.to_string())?;
        loop {
            let message=rpc::next(&mut *ws,&mut input).await;
            let outgoing=match message {
                Err(v) if self.control.peek()["canOperate"]==true && (v["type"]=="takeControl" || self.control.peek()["controller"]=="you")=>v.to_string(),
                Err(_)=>continue,
                Ok(Some(Ok(WebSocketMessage::Text(s))))=>{
                    let v:Value=serde_json::from_str(&s).map_err(|e|e.to_string())?;
                    match text(&v,"type") {
                        "control"=>self.control.set(v),
                        "viewport"=>self.size.set((v["width"].as_f64().unwrap_or_default(),v["height"].as_f64().unwrap_or_default())),
                        _=>(),
                    }
                    continue
                },
                Ok(Some(Ok(WebSocketMessage::Binary(bytes))))=>{
                    if !bytes.is_empty(){
                        let parts=js_sys::Array::of1(&js_sys::Uint8Array::from(bytes.as_slice()));
                        let opts=BlobPropertyBag::new();opts.set_type("image/jpeg");
                        let blob=Blob::new_with_u8_array_sequence_and_options(&parts,&opts).map_err(|_|"Invalid preview frame")?;
                        let url=Url::create_object_url_with_blob(&blob).map_err(|_|"Cannot display preview")?;
                        self.frame.set(Some(Frame(url)));
                    }
                    r#"{"type":"ack"}"#.to_owned()
                },
                _=>return Err("Preview disconnected. Reopen the tab to reconnect.".into()),
            };
            ws.send(WebSocketMessage::Text(outgoing)).await.map_err(|e|e.to_string())?;
        }
    }
}

#[component]
fn Viewer(tab:String)->Element {
    let a=use_context::<App>();
    let (tx,rx)=use_hook(||{let (tx,rx)=rpc::channel();(tx,Rc::new(std::cell::RefCell::new(Some(rx))))});
    let screen=Screen{frame:use_signal(||None),control:use_signal(Value::default),size:use_signal(||(0.,0.)),input:use_signal(||tx)};
    let mut error=use_signal(String::new);
    use_future(move ||{
        let queue=rx.borrow_mut().take().unwrap();let tab=tab.clone();let thread=a.thread.peek().clone();
        async move{if let Err(e)=screen.stream(thread,tab,queue).await{error.set(e)}}
    });
    let control=screen.control.read();let mine=control["controller"]=="you";
    rsx!{
        if !error.read().is_empty(){p{role:"alert","{error}"}}else{
            if control["canOperate"]==true{
                button{onclick:move |_|screen.input.peek().send(json!({"type":if mine{"releaseControl"}else{"takeControl"}})),if mine{"Release control"}else{"Take control"}}
            }
            if mine{
                for (label,command) in [("Back",json!({"type":"history","delta":-1})),("Forward",json!({"type":"history","delta":1})),("Reload",json!({"type":"reload"}))]{
                    button{onclick:move |_|screen.input.peek().send(command.clone()),"{label}"}
                }
                input{aria_label:"Type in preview",placeholder:"Type in preview and press Enter",onkeydown:move |e|{
                    if e.key()==Key::Enter && !e.is_composing() && let Some(field)=element::<web_sys::HtmlInputElement>("remote-text"){
                        screen.input.peek().send(json!({"type":"text","text":field.value()}));field.set_value("");
                    }
                },id:"remote-text"}
            }
            if let Some(frame)=screen.frame.read().as_ref(){
                img{id:"preview-frame",width:"100%",alt:"Server browser preview",src:frame.0.as_str(),onclick:move |e|screen.click(e)}
            }else{p{role:"status","Waiting for preview…"}}
        }
    }
}
