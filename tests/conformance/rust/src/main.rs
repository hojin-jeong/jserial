use std::cmp::Ordering;
use std::io::Read;

use jserial::{BigInt, Codec, Value};
use serde_json::{json, Map, Value as Json};

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        out.push(B64[(b0 >> 2) as usize] as char);
        out.push(B64[(((b0 & 3) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64[(((b1 & 15) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64[(b2 & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_digit(c: u8) -> Result<u32, String> {
    match c {
        b'A'..=b'Z' => Ok((c - b'A') as u32),
        b'a'..=b'z' => Ok((c - b'a' + 26) as u32),
        b'0'..=b'9' => Ok((c - b'0' + 52) as u32),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(format!("invalid base64 character: {}", c as char)),
    }
}

fn b64_decode(text: &str) -> Result<Vec<u8>, String> {
    let bytes = text.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err("invalid base64 length".to_string());
    }
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index + 1 == bytes.len() / 4;
        if chunk[0] == b'=' || chunk[1] == b'=' {
            return Err("invalid base64 padding".to_string());
        }
        let c0 = b64_digit(chunk[0])?;
        let c1 = b64_digit(chunk[1])?;
        let p2 = chunk[2] == b'=';
        let p3 = chunk[3] == b'=';
        if p2 && !p3 {
            return Err("invalid base64 padding".to_string());
        }
        if (p2 || p3) && !last {
            return Err("invalid base64 padding".to_string());
        }
        let c2 = if p2 { 0 } else { b64_digit(chunk[2])? };
        let c3 = if p3 { 0 } else { b64_digit(chunk[3])? };
        out.push(((c0 << 2) | (c1 >> 4)) as u8);
        if !p2 {
            out.push((((c1 & 15) << 4) | (c2 >> 2)) as u8);
        }
        if !p3 {
            out.push((((c2 & 3) << 6) | c3) as u8);
        }
    }
    Ok(out)
}

fn scalar_string(value: &Json) -> Result<String, String> {
    match value {
        Json::String(text) => Ok(text.clone()),
        Json::Number(number) => Ok(number.to_string()),
        _ => Err(format!("expected a string scalar, got {value}")),
    }
}

fn build_bytes(spec: &Map<String, Json>) -> Result<Vec<u8>, String> {
    if let Some(Json::String(text)) = spec.get("v") {
        return b64_decode(text);
    }
    if spec.get("pattern").and_then(Json::as_str) == Some("seq31") {
        let size = scalar_string(spec.get("size").ok_or("bytes spec missing size")?)?;
        let n: usize = size
            .parse()
            .map_err(|_| format!("invalid bytes size {size:?}"))?;
        let mut out = vec![0u8; n];
        for (i, byte) in out.iter_mut().enumerate() {
            *byte = ((i * 31 + 7) & 0xff) as u8;
        }
        return Ok(out);
    }
    Err("unknown bytes description".to_string())
}

fn build_value(raw: &Json) -> Result<Value, String> {
    let spec = raw.as_object().ok_or("value spec must be an object")?;
    let tag = spec.get("$").and_then(Json::as_str).unwrap_or("");
    match tag {
        "null" => Ok(Value::Null),
        "undefined" => Ok(Value::Undefined),
        "bool" => Ok(Value::Bool(
            spec.get("v")
                .and_then(Json::as_bool)
                .ok_or("bool spec missing v")?,
        )),
        "number" => {
            let text = scalar_string(spec.get("v").ok_or("number spec missing v")?)?;
            let value: f64 = text
                .parse()
                .map_err(|_| format!("invalid number {text:?}"))?;
            Ok(Value::Number(value))
        }
        "string" => Ok(Value::String(
            spec.get("v")
                .and_then(Json::as_str)
                .ok_or("string spec missing v")?
                .to_string(),
        )),
        "bigint" => {
            let text = scalar_string(spec.get("v").ok_or("bigint spec missing v")?)?;
            let value =
                BigInt::from_decimal(&text).ok_or_else(|| format!("invalid bigint {text:?}"))?;
            Ok(Value::BigInt(value))
        }
        "date" => {
            let text = scalar_string(spec.get("ms").ok_or("date spec missing ms")?)?;
            let ms: i64 = text
                .parse()
                .map_err(|_| format!("invalid date ms {text:?}"))?;
            Ok(Value::Date(ms as f64))
        }
        "bytes" => Ok(Value::Bytes(build_bytes(spec)?)),
        "array" => {
            let list = spec
                .get("v")
                .and_then(Json::as_array)
                .ok_or("array spec missing v")?;
            let mut items = Vec::with_capacity(list.len());
            for item in list {
                items.push(build_value(item)?);
            }
            Ok(Value::Array(items))
        }
        "set" => {
            let list = spec
                .get("v")
                .and_then(Json::as_array)
                .ok_or("set spec missing v")?;
            let mut items = Vec::with_capacity(list.len());
            for item in list {
                items.push(build_value(item)?);
            }
            Ok(Value::Set(items))
        }
        "object" => {
            let pairs = spec
                .get("v")
                .and_then(Json::as_array)
                .ok_or("object spec missing v")?;
            let mut entries = Vec::with_capacity(pairs.len());
            for pair in pairs {
                let entry = pair.as_array().ok_or("object entry must be an array")?;
                if entry.len() != 2 {
                    return Err("object entry must have two elements".to_string());
                }
                let key = entry[0]
                    .as_str()
                    .ok_or("object key must be a string")?
                    .to_string();
                entries.push((key, build_value(&entry[1])?));
            }
            Ok(Value::Object(entries))
        }
        other => Err(format!("unknown value tag {other:?}")),
    }
}

fn utf16_cmp(a: &str, b: &str) -> Ordering {
    let mut left = a.encode_utf16();
    let mut right = b.encode_utf16();
    loop {
        match (left.next(), right.next()) {
            (Some(x), Some(y)) => match x.cmp(&y) {
                Ordering::Equal => {}
                order => return order,
            },
            (Some(_), None) => return Ordering::Greater,
            (None, Some(_)) => return Ordering::Less,
            (None, None) => return Ordering::Equal,
        }
    }
}

fn describe_value(value: &Value) -> Result<Json, String> {
    match value {
        Value::Null => Ok(json!({ "$": "null" })),
        Value::Undefined => Ok(json!({ "$": "undefined" })),
        Value::Bool(v) => Ok(json!({ "$": "bool", "v": v })),
        Value::Number(v) => Ok(json!({ "$": "number", "bits": format!("{:016x}", v.to_bits()) })),
        Value::String(v) => Ok(json!({ "$": "string", "v": v })),
        Value::BigInt(v) => Ok(json!({ "$": "bigint", "v": v.to_decimal() })),
        Value::Date(ms) => Ok(json!({ "$": "date", "ms": format!("{}", *ms as i64) })),
        Value::Bytes(v) => Ok(json!({ "$": "bytes", "v": b64_encode(v) })),
        Value::Set(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(describe_value(item)?);
            }
            Ok(json!({ "$": "set", "v": out }))
        }
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(describe_value(item)?);
            }
            Ok(json!({ "$": "array", "v": out }))
        }
        Value::Object(entries) => {
            let mut sorted: Vec<&(String, Value)> = entries.iter().collect();
            sorted.sort_by(|a, b| utf16_cmp(&a.0, &b.0));
            let mut out = Vec::with_capacity(sorted.len());
            for (key, item) in sorted {
                out.push(Json::Array(vec![
                    Json::String(key.clone()),
                    describe_value(item)?,
                ]));
            }
            Ok(json!({ "$": "object", "v": out }))
        }
    }
}

fn decode_frame(codec: &mut Codec, b64: &str) -> Result<Value, String> {
    let bytes = b64_decode(b64)?;
    codec.decode(&bytes).map_err(|err| err.to_string())
}

fn run(codec: &mut Codec, request: &Json) -> Result<Json, String> {
    let mode = request
        .get("mode")
        .and_then(Json::as_str)
        .ok_or("request missing mode")?;
    match mode {
        "encode" => {
            let values = request
                .get("values")
                .and_then(Json::as_object)
                .ok_or("encode request missing values")?;
            let mut frames = Map::new();
            for (name, spec) in values {
                let value = build_value(spec).map_err(|err| format!("encode {name}: {err}"))?;
                let frame = codec
                    .encode(&value)
                    .map_err(|err| format!("encode {name}: {err}"))?;
                frames.insert(name.clone(), Json::String(b64_encode(&frame)));
            }
            Ok(json!({ "frames": frames }))
        }
        "decode" => {
            let frames_in = request
                .get("frames")
                .and_then(Json::as_object)
                .ok_or("decode request missing frames")?;
            let mut frames = Map::new();
            for (key, b64) in frames_in {
                let text = b64
                    .as_str()
                    .ok_or_else(|| format!("decode {key}: frame must be a string"))?;
                let value =
                    decode_frame(codec, text).map_err(|err| format!("decode {key}: {err}"))?;
                let desc = describe_value(&value).map_err(|err| format!("decode {key}: {err}"))?;
                frames.insert(key.clone(), desc);
            }
            let mut response = Map::new();
            response.insert("frames".to_string(), Json::Object(frames));
            if let Some(js_only) = request.get("jsOnlyFrames").and_then(Json::as_object) {
                let mut out = Map::new();
                for (name, b64) in js_only {
                    let text = b64
                        .as_str()
                        .ok_or_else(|| format!("JS-only {name}: frame must be a string"))?;
                    match decode_frame(codec, text) {
                        Err(error) => {
                            out.insert(name.clone(), json!({ "error": error }));
                        }
                        Ok(value) => {
                            let decoded = match describe_value(&value) {
                                Ok(description) => description,
                                Err(_) => Json::String(format!("{value:?}")),
                            };
                            out.insert(name.clone(), json!({ "decoded": decoded }));
                        }
                    }
                }
                response.insert("jsOnly".to_string(), Json::Object(out));
            }
            Ok(Json::Object(response))
        }
        other => Err(format!("unknown mode {other:?}")),
    }
}

fn main() {
    let mut input = String::new();
    if let Err(err) = std::io::stdin().read_to_string(&mut input) {
        eprintln!("read request: {err}");
        std::process::exit(1);
    }
    let request: Json = match serde_json::from_str(&input) {
        Ok(request) => request,
        Err(err) => {
            eprintln!("parse request: {err}");
            std::process::exit(1);
        }
    };
    let mut codec = Codec::new();
    let response = match run(&mut codec, &request) {
        Ok(response) => response,
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    };
    match serde_json::to_string(&response) {
        Ok(text) => {
            if let Err(err) = std::io::Write::write_all(&mut std::io::stdout(), text.as_bytes()) {
                eprintln!("write response: {err}");
                std::process::exit(1);
            }
        }
        Err(err) => {
            eprintln!("marshal response: {err}");
            std::process::exit(1);
        }
    }
}
