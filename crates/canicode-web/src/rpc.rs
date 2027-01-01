use std::{cell::{Cell, RefCell}, collections::{HashMap, VecDeque}, future::poll_fn, rc::Rc, task::{Poll, Waker}};
use canicode_protocol::rpc::{RpcFromServer, RpcRequestId, RpcExit};
use serde_json::{Value,json};
use t3_client::{transport::{HttpRequest,Transport,WebSocketConnectRequest,WebSocketMessage,WebSocketPurpose},wasm_transport::WasmTransport};

pub type Reply = Result<Value,String>;
struct Queue<T> {
    values: VecDeque<T>,
    waiter: Option<Waker>,
    closed: bool,
}
pub struct Sender<T>(Rc<RefCell<Queue<T>>>);
pub struct Receiver<T>(Rc<RefCell<Queue<T>>>);
impl<T> Clone for Sender<T> { fn clone(&self)->Self { Self(self.0.clone()) } }
impl<T> Sender<T> {
    pub fn send(&self, value:T) {
        let mut q = self.0.borrow_mut();
        if q.closed {return}
        q.values.push_back(value);
        let w = q.waiter.take();
        drop(q);
        if let Some(w)=w { w.wake() }
    }
}
impl<T> Drop for Sender<T> {
    fn drop(&mut self) {
        if Rc::strong_count(&self.0)==2 {
            let mut q=self.0.borrow_mut();
            q.closed=true;
            let w=q.waiter.take();
            drop(q);
            if let Some(w)=w { w.wake() }
        }
    }
}
impl<T> Drop for Receiver<T> { fn drop(&mut self){let mut q=self.0.borrow_mut();q.closed=true;q.waiter=None;} }
impl<T> Receiver<T> {
    pub fn try_recv(&mut self)->Option<T>{self.0.borrow_mut().values.pop_front()}
    pub async fn recv(&mut self)->Option<T>{
        poll_fn(|cx| {
            if let Some(v)=self.try_recv(){return Poll::Ready(Some(v))}
            let mut q=self.0.borrow_mut();
            if q.closed{return Poll::Ready(None)}
            q.waiter=Some(cx.waker().clone());
            Poll::Pending
        }).await
    }
}
pub fn channel<T>() -> (Sender<T>,Receiver<T>) {
    let q=Rc::new(RefCell::new(Queue{values:VecDeque::new(),waiter:None,closed:false}));
    (Sender(q.clone()),Receiver(q))
}

pub async fn fetch(mut request:HttpRequest)->Result<Vec<u8>,String>{
    request=request.with_header("x-t3-orchestration-protocol","2").with_timeout_ms(30000);
    let response=WasmTransport::from_browser_origin().map_err(|e|e.to_string())?.http_request(request).await.map_err(|e|e.to_string())?;
    if !response.is_success(){return Err(format!("Request failed (HTTP {})",response.status))}
    Ok(response.body)
}
pub async fn http(request:HttpRequest)->Reply{
    serde_json::from_slice(&fetch(request).await?).map_err(|e|e.to_string())
}
pub fn id()->String {
    let mut bytes=[0u8;16];
    web_sys::window().unwrap().crypto().unwrap().get_random_values_with_u8_array(&mut bytes).unwrap();
    bytes[6]=(bytes[6]&15)|64;
    bytes[8]=(bytes[8]&63)|128;
    let s=format!("{:032x}",u128::from_be_bytes(bytes));
    format!("{}-{}-{}-{}-{}",&s[..8],&s[8..12],&s[12..16],&s[16..20],&s[20..])
}

#[derive(Clone)]
pub struct Rpc {
    serial: Rc<Cell<i64>>,
    tx: Sender<Value>,
    pending: Rc<RefCell<HashMap<RpcRequestId,Sender<Reply>>>>,
}
pub struct Subscription { rpc:Rpc, id:RpcRequestId, rx:Receiver<Reply> }
impl Subscription {
    pub async fn next(&mut self)->Option<Reply>{self.rx.recv().await}
}
impl Drop for Subscription {
    fn drop(&mut self){
        if self.rpc.pending.borrow_mut().remove(&self.id).is_some(){
            self.rpc.tx.send(json!({"_tag":"Interrupt","requestId":self.id}));
        }
    }
}
impl Rpc {
    pub fn same(&self,other:&Self)->bool{Rc::ptr_eq(&self.serial,&other.serial)}
    pub fn subscribe(&self,tag:&str,payload:Value)->Subscription{
        let serial=self.serial.get()+1;
        self.serial.set(serial);
        let id=RpcRequestId::String(serial.to_string());
        let (tx,rx)=channel();
        if self.tx.0.borrow().closed {tx.send(Err("Disconnected".into()));} else {
            self.pending.borrow_mut().insert(id.clone(),tx);
            self.tx.send(json!({"_tag":"Request","id":id,"tag":tag,"payload":payload,"headers":[]}));
        }
        Subscription{rpc:self.clone(),id,rx}
    }
    pub async fn call(&self,tag:&str,payload:Value)->Reply{
        self.subscribe(tag,payload).next().await.unwrap_or_else(||Err(format!("{tag}: connection closed")))
    }
    fn deliver(&self, message:RpcFromServer)->Result<(),String>{
        let mut pending=self.pending.borrow_mut();
        match message {
            RpcFromServer::Chunk{request_id,values}=>if let Some(tx)=pending.get(&request_id){
                for v in values {tx.send(Ok(v))}
                self.tx.send(json!({"_tag":"Ack","requestId":request_id}));
            },
            RpcFromServer::Exit{request_id,exit}=>if let Some(tx)=pending.remove(&request_id){
                match exit {
                    RpcExit::Success{value}=>tx.send(Ok(value)),
                    RpcExit::Failure{cause}=>{
                        let reasons=json!(cause);
                        tx.send(Err(reasons[0]["error"]["message"].as_str().unwrap_or("The server declined this request").to_owned()))
                    }
                }
            },
            RpcFromServer::Pong{}=>(),
            _=>return Err("Server reported a protocol error. Reconnect to refresh.".into()),
        }
        Ok(())
    }
}

// Both RPC and preview sockets are full-duplex. The browser transport's recv only
// polls its message queue, so cancelling a pending read cannot lose a frame.
pub async fn next(
    socket:&mut dyn t3_client::transport::WebSocketStream,
    outgoing:&mut Receiver<Value>,
)->Result<Option<Result<WebSocketMessage,t3_client::transport::TransportError>>,Value>{
    let mut receive=socket.recv();
    let mut send=std::pin::pin!(outgoing.recv());
    poll_fn(|cx|{
        if let Poll::Ready(Some(out))=send.as_mut().poll(cx){return Poll::Ready(Err(out))}
        receive.as_mut().poll(cx).map(Ok)
    }).await
}

pub async fn connect(ready:impl FnOnce(Rpc))->Result<(),String>{
    let transport=WasmTransport::from_browser_origin().map_err(|e|e.to_string())?;
    let mut ws=transport.open_websocket(WebSocketConnectRequest::new("/ws").with_purpose(WebSocketPurpose::Rpc).with_header("x-t3-orchestration-protocol","2")).await.map_err(|e|e.to_string())?;
    let (tx,mut rx)=channel();
    let rpc=Rpc{serial:Rc::default(),tx,pending:Rc::default()};
    ready(rpc.clone());
    let result=async {
        loop {
            let bytes=match next(&mut *ws,&mut rx).await {
                Err(out)=>{ws.send(WebSocketMessage::Text(out.to_string())).await.map_err(|e|e.to_string())?;continue},
                Ok(Some(Ok(WebSocketMessage::Binary(bytes))))=>bytes,
                Ok(Some(Ok(WebSocketMessage::Text(text))))=>text.into_bytes(),
                _=>return Err("Disconnected. Reconnect to resume live updates.".to_owned()),
            };
            for msg in serde_json::Deserializer::from_slice(&bytes).into_iter::<RpcFromServer>() {
                rpc.deliver(msg.map_err(|e|format!("Invalid response: {e}"))?)?;
            }
        }
    }.await;
    rpc.pending.borrow_mut().clear();
    result
}
