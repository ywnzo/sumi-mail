use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, ImageReader, Limits};
use mail_parser::MessageParser;
use resvg::{tiny_skia, usvg};
use sha2::{Digest, Sha256};
use std::io::Cursor;

pub const MAX_PHOTO_BYTES: usize = 5 * 1024 * 1024;
const MAX_SVG_BYTES: usize = 32 * 1024;
const SIZE: u32 = 72;

pub fn thumbnail(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() > MAX_PHOTO_BYTES {
        return None;
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    if !matches!(
        reader.format(),
        Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)
    ) {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(80 * 1024 * 1024);
    reader.limits(limits);
    let mut output = Cursor::new(Vec::new());
    reader
        .decode()
        .ok()?
        .thumbnail(SIZE, SIZE)
        .write_to(&mut output, ImageFormat::Png)
        .ok()?;
    Some(output.into_inner())
}

pub fn receiver_id(value: &str) -> Option<String> {
    let value = value.trim();
    if value.len() > 253
        || !value.contains('.')
        || !value.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
        })
    {
        return None;
    }
    Some(value.to_ascii_lowercase())
}

fn without_comments(header: &str) -> Option<String> {
    let mut clean = String::new();
    let mut depth = 0usize;
    let mut escaped = false;
    for ch in header.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if depth > 0 => escaped = true,
            '(' => {
                if depth == 0 {
                    clean.push(' ');
                }
                depth += 1;
            }
            ')' => depth = depth.checked_sub(1)?,
            // Quoted values aren't needed for the receiver ID or BIMI domain.
            '"' | '\\' if depth == 0 => return None,
            _ if depth == 0 => clean.push(ch),
            _ => {}
        }
    }
    (depth == 0).then_some(clean)
}

pub fn bimi_thumbnail(headers: &[u8], receiver: &str) -> Option<Vec<u8>> {
    if headers.len() > 128 * 1024 {
        return None;
    }
    let message = MessageParser::default().parse_headers(headers)?;
    let mut indicators = message
        .headers_raw()
        .filter(|(name, _)| name.eq_ignore_ascii_case("BIMI-Indicator"));
    let (_, indicator) = indicators.next()?;
    if indicators.next().is_some() || indicator.len() > MAX_SVG_BYTES * 3 / 2 {
        return None;
    }
    let from = message.from()?.as_list()?;
    let [author] = from else { return None };
    let (_, author_domain) = author.address()?.rsplit_once('@')?;
    let author_domain = receiver_id(author_domain)?;
    if message
        .headers_raw()
        .filter(|(name, _)| name.eq_ignore_ascii_case("From"))
        .count()
        != 1
    {
        return None;
    }
    let mut result = None;
    for (_, header) in message
        .headers_raw()
        .filter(|(name, _)| name.eq_ignore_ascii_case("Authentication-Results"))
    {
        let Some(clean) = without_comments(header) else {
            continue;
        };
        let mut clauses = clean.split(';');
        let mut service = clauses.next()?.split_ascii_whitespace();
        if !service
            .next()
            .is_some_and(|id| id.eq_ignore_ascii_case(receiver))
            || !matches!(service.next(), None | Some("1"))
            || service.next().is_some()
        {
            continue;
        }
        for clause in clauses {
            let mut fields = clause.split_ascii_whitespace();
            let Some(status) = fields.next() else {
                continue;
            };
            let Some((method, status)) = status.split_once('=') else {
                continue;
            };
            if !method.eq_ignore_ascii_case("bimi") {
                continue;
            }
            if result.is_some() || !status.eq_ignore_ascii_case("pass") {
                return None;
            }
            let mut domain = None;
            let mut hash = None;
            for field in fields {
                let Some((key, value)) = field.split_once('=') else {
                    continue;
                };
                if key.eq_ignore_ascii_case("header.d") {
                    if domain.is_some() {
                        return None;
                    }
                    domain = Some(receiver_id(value)?);
                }
                if key.eq_ignore_ascii_case("policy.indicator-hash") {
                    if hash.is_some() {
                        return None;
                    }
                    hash = Some(value.to_ascii_lowercase());
                }
            }
            let domain = domain?;
            if author_domain != domain
                && !author_domain
                    .strip_suffix(&domain)
                    .is_some_and(|left| left.ends_with('.'))
            {
                return None;
            }
            result = Some(hash);
        }
    }
    let hash = result?;
    let encoded = indicator
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect::<Vec<_>>();
    let svg = STANDARD.decode(encoded).ok()?;
    if let Some(hash) = hash {
        if hash.len() < 8 || !format!("{:x}", Sha256::digest(&svg)).ends_with(&hash) {
            return None;
        }
    }
    svg_thumbnail(std::str::from_utf8(&svg).ok()?)
}

pub(crate) fn svg_thumbnail(svg: &str) -> Option<Vec<u8>> {
    if svg.len() > MAX_SVG_BYTES {
        return None;
    }
    let document = roxmltree::Document::parse(svg).ok()?;
    let root = document.root_element();
    let namespace = Some("http://www.w3.org/2000/svg");
    if root.tag_name().name() != "svg" || root.attribute("baseProfile") != Some("tiny-ps") {
        return None;
    }
    for node in document.descendants().filter(|node| node.is_element()) {
        let tag = node.tag_name();
        if tag.namespace() != namespace
            || !matches!(
                tag.name(),
                "svg"
                    | "title"
                    | "desc"
                    | "defs"
                    | "g"
                    | "path"
                    | "rect"
                    | "circle"
                    | "ellipse"
                    | "line"
                    | "polyline"
                    | "polygon"
                    | "linearGradient"
                    | "radialGradient"
                    | "stop"
            )
        {
            return None;
        }
        for attribute in node.attributes() {
            if attribute.name().eq_ignore_ascii_case("href") || attribute.name().starts_with("on") {
                return None;
            }
        }
    }
    let tree = usvg::Tree::from_str(svg, &usvg::Options::default()).ok()?;
    let size = tree.size();
    let scale = SIZE as f32 / size.width().max(size.height());
    let mut pixels = tiny_skia::Pixmap::new(SIZE, SIZE)?;
    let fit = tiny_skia::Transform::from_scale(scale, scale).post_translate(
        (SIZE as f32 - scale * size.width()) / 2.,
        (SIZE as f32 - scale * size.height()) / 2.,
    );
    resvg::render(&tree, fit, &mut pixels.as_mut());
    pixels.encode_png().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOGO: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" baseProfile="tiny-ps" version="1.2" viewBox="0 0 100 100"><title>Brand</title><rect width="100" height="100" fill="green"/></svg>"#;

    fn headers(auth: &str, from: &str, svg: &str, extras: &str) -> String {
        format!(
            "From: {from}\r\nAuthentication-Results: {auth}\r\nBIMI-Indicator: {}\r\n{extras}\r\n",
            STANDARD.encode(svg)
        )
    }

    #[test]
    fn rasterizes_only_message_bound_provider_validated_indicators() {
        let hash = format!("{:x}", Sha256::digest(LOGO));
        let auth = format!("mx.example.net; bimi=pass (validated) header.d=example.com\r\n\tpolicy.indicator-hash={hash}");
        let fixture = headers(&auth, "Brand <hello@eu.example.com>", LOGO, "");
        let png = bimi_thumbnail(fixture.as_bytes(), "mx.example.net").unwrap();
        assert_eq!(image::load_from_memory(&png).unwrap().width(), SIZE);
        assert!(bimi_thumbnail(fixture.as_bytes(), "other.example.net").is_none());
        for fixture in [
            headers(&auth, "hello@badexample.com", LOGO, ""),
            headers(
                &auth,
                "hello@example.com",
                LOGO,
                "BIMI-Indicator: dGVzdA==\r\n",
            ),
            headers(
                &auth,
                "hello@example.com",
                &LOGO.replace("green", "red"),
                "",
            ),
            headers(
                "mx.example.net; dkim=pass (comment; bimi=pass header.d=example.com)",
                "hello@example.com",
                LOGO,
                "",
            ),
            headers(
                "mx.example.net; bimi=pass header.d=example.com",
                "hello@example.com",
                &LOGO.replace(
                    "<title>",
                    "<image href=\"https://example.com/image\"/><title>",
                ),
                "",
            ),
            headers(
                "mx.example.net; bimi=pass header.d=example.com",
                "hello@example.com, other@example.com",
                LOGO,
                "",
            ),
        ] {
            assert!(
                bimi_thumbnail(fixture.as_bytes(), "mx.example.net").is_none(),
                "{fixture}"
            );
        }
    }

    #[test]
    fn contact_photos_are_raster_thumbnails() {
        assert!(thumbnail(LOGO.as_bytes()).is_none());
        let source = svg_thumbnail(LOGO).unwrap();
        let png = thumbnail(&source).unwrap();
        assert_eq!(image::load_from_memory(&png).unwrap().height(), SIZE);
    }
}
