use dioxus::prelude::*;

// Keep unsupported TeX visible. Never pass message content through innerHTML.
fn atom(input: &str) -> (&str, &str) {
    let input = input.trim_start();
    let Some(first) = input.chars().next() else { return ("", "") };
    if first == '{' {
        let mut depth = 1;
        for (i, c) in input.char_indices().skip(1) {
            match c {
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => continue,
            }
            if depth == 0 { return (&input[1..i], &input[i+1..]); }
        }
        return (input, "");
    }
    let end = if first == '\\' {
        1 + input[1..].bytes().take_while(u8::is_ascii_alphabetic).count()
    } else { first.len_utf8() };
    input.split_at(end)
}

fn formula(mut source: &str, depth: usize) -> Element {
    if depth > 16 || source.len() > 8192 { return rsx!{code{"{source}"}}; }
    let mut parts = Vec::new();
    while !source.is_empty() {
        if let Some(i) = source.find(['\\','^','_']) && i > 0 {
            let literal = &source[..i];
            parts.push(rsx!{"{literal}"});
            source = &source[i..];
        } else if !source.starts_with(['\\','^','_']) {
            parts.push(rsx!{"{source}"});
            break;
        }
        let (op, rest) = atom(source);
        source = rest;
        if matches!(op, "^" | "_" | "\\frac" | "\\sqrt" | "\\text") && !rest.is_empty() {
            let (arg, rest) = atom(rest);
            source = rest;
            parts.push(match op {
                "^" => rsx!{sup{{formula(arg, depth+1)}}},
                "_" => rsx!{sub{{formula(arg, depth+1)}}},
                "\\sqrt" => rsx!{span{"√" span{class:"radicand",{formula(arg, depth+1)}}}},
                "\\text" => rsx!{span{class:"math-text","{arg}"}},
                _ => {
                    let (denominator, rest) = atom(rest);
                    source = rest;
                    rsx!{span{class:"fraction",span{{formula(arg, depth+1)}}span{{formula(denominator, depth+1)}}}}
                }
            });
        } else {
            let symbol = match op {
                "\\pi"=>"π", "\\alpha"=>"α", "\\beta"=>"β", "\\gamma"=>"γ", "\\theta"=>"θ",
                "\\mu"=>"μ", "\\sigma"=>"σ", "\\lambda"=>"λ", "\\Delta"=>"Δ", "\\infty"=>"∞",
                "\\sum"=>"∑", "\\int"=>"∫", "\\prod"=>"∏", "\\partial"=>"∂", "\\pm"=>"±",
                "\\to"=>"→", "\\neq"=>"≠", "\\leq"=>"≤", "\\geq"=>"≥", "\\times"=>"×",
                "\\cdot"=>"·", "\\approx"=>"≈", "\\left"|"\\right"=>"", other=>other,
            };
            parts.push(rsx!{"{symbol}"});
        }
    }
    rsx!{for part in parts{{part}}}
}

pub fn render(source: &str) -> Element {
    rsx!{span{role:"math",class:"math",aria_label:source,{formula(source,0)}}}
}
