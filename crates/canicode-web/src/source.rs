use crate::locale::Msg;

pub const PASTE:usize=32*1024;
pub const LIMIT:usize=canicode_plan::PLAN_LIMITS.max_bytes;

fn valid_id(id:&str)->bool{
    !id.is_empty() && id.len()<=128 && id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')
}

// Other clients slug long or non-ASCII attachment IDs with two UTF-16 FNV passes.
pub fn file_key(id:&str)->String{
    let raw=format!("file_{id}");
    if valid_id(&raw){return raw}
    let mut prefix=String::new();
    let mut dash=false;
    for c in raw.chars(){
        if c.is_ascii_alphanumeric() || matches!(c,'_'|'-'){prefix.push(c);dash=false}
        else if !dash{prefix.push('-');dash=true}
    }
    let slug=prefix.trim_matches('-');
    let units:Vec<_>=raw.encode_utf16().collect();
    let update=|hash:u32,c:&u16|(hash^u32::from(*c)).wrapping_mul(0x0100_0193);
    let forward=units.iter().fold(0x811c_9dc5,update);
    let reverse=units.iter().rev().fold(0x9dc5_811c,update);
    format!("{}-{forward:08x}{reverse:08x}",&slug[..slug.len().min(48)])
}

fn next_chip(rest:&str)->Option<(&str,&str,&str)>{
    let marker="](t3-context://v1/";
    let mut offset=0;
    while let Some(index)=rest[offset..].find(marker){
        let end=offset+index;
        offset=end+marker.len();
        let Some(close)=rest.as_bytes()[offset..].iter().take(201).position(|b|*b==b')') else {continue};
        let Some((kind,id))=rest[offset..offset+close].split_once('/') else {continue};
        if kind.is_empty() || kind.len()>40 || !kind.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||b==b'-') || !valid_id(id){continue}
        let Some((start,'['))=rest[..end].char_indices().rev().take(513).find(|(_,c)|matches!(c,'['|']'|'\n')) else {continue};
        let prefix=rest[..start].strip_suffix('!').unwrap_or(&rest[..start]);
        return Some((prefix,id,&rest[offset+close+1..]))
    }
    None
}

pub fn has_text(mut rest:&str)->bool{
    while let Some((before,_,after))=next_chip(rest){
        if !before.trim().is_empty(){return true}
        rest=after;
    }
    !rest.trim().is_empty()
}

// A chip is an insertion point, never Markdown for the plan compiler.
pub fn resolve(mut rest:&str,mut files:Vec<(String, Vec<u8>)>)->Result<String,Msg>{
    let mut result=String::new();
    let mut separator=false;
    let mut append=|bytes:&[u8]|->Result<(),Msg>{
        if result.len()+usize::from(separator)+bytes.len()>LIMIT{return Err(Msg::PlanExceedsLimit)}
        let text=std::str::from_utf8(bytes).map_err(|_|Msg::PlanInvalidUtf8)?;
        if separator{result.push('\n')}
        separator=true;
        result.push_str(text);
        Ok(())
    };
    while let Some((prefix,id,after))=next_chip(rest){
        if !prefix.trim().is_empty(){append(prefix.as_bytes())?}
        if let Some(i)=files.iter().position(|(key,_)|key==id){append(&files.remove(i).1)?}
        rest=after;
    }
    if !rest.trim().is_empty(){append(rest.as_bytes())?}
    for (_,bytes) in files{append(&bytes)?}
    if result.trim().is_empty(){Err(Msg::PlanEmpty)}else{Ok(result)}
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn byte_limit_includes_separator_and_chips_resolve_once_in_place(){
        let input="a [notes](t3-context://v1/file/file_f) end";
        assert!(has_text(input));
        assert!(!has_text(" ![image](t3-context://v1/image/image_a) "));
        let id=file_key("nested/file.md");
        let refs=format!("[file](t3-context://v1/file/{id})\n[file](t3-context://v1/file/{id})\nnext");
        assert_eq!(resolve(&refs,vec![(id,b"plan".to_vec())]).ok().as_deref(),Some("plan\n\nnext"));
        assert_eq!(resolve(input,vec![("file_f".into(),b"body".to_vec())]).ok().as_deref(),Some("a \nbody\n end"));
        let text="é".repeat(LIMIT/2);
        assert_eq!(resolve(&text,vec![]).ok().as_deref(),Some(text.as_str()));
        assert!(matches!(resolve(&text,vec![("file_a".into(),vec![])]),Err(Msg::PlanExceedsLimit)));
        assert!(matches!(resolve("",vec![("file_a".into(),vec![255])]),Err(Msg::PlanInvalidUtf8)));
        assert!(matches!(resolve("[x](t3-context://v1/image/image_a)",vec![]),Err(Msg::PlanEmpty)));
    }
}
