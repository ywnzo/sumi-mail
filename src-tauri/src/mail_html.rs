use crate::mail_image::{data_image, embedded_data_url, remote_url};
use ammonia::{Builder, UrlRelative};
use dom_query::Document;
use mail_parser::{Message, MimeHeaders};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashMap;
use tauri::Url;

pub const CACHE_VERSION: u8 = 4;
pub const MAX_HTML_BYTES: usize = 1024 * 1024;
const MAX_RENDERED_BYTES: usize = 4 * 1024 * 1024;
const MAX_STYLE_BYTES: usize = 64 * 1024;

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormattedMail {
    pub html: String,
    pub styles: String,
    pub body_style: String,
    pub body_class: String,
    pub body_background: String,
    pub remote_images: Vec<String>,
}

pub fn clean_outgoing(html: &str) -> String {
    Builder::new()
        .tags(
            [
                "a",
                "strong",
                "b",
                "em",
                "i",
                "u",
                "s",
                "strike",
                "p",
                "div",
                "br",
                "ul",
                "ol",
                "li",
                "blockquote",
                "pre",
                "code",
                "sub",
                "sup",
                "font",
            ]
            .into_iter()
            .collect(),
        )
        .generic_attributes(Default::default())
        .tag_attributes(
            [
                ("a", ["href"].into_iter().collect()),
                ("font", ["face", "size"].into_iter().collect()),
            ]
            .into_iter()
            .collect(),
        )
        .url_schemes(["http", "https"].into_iter().collect())
        .url_relative(UrlRelative::Deny)
        .clean_content_tags(
            [
                "script", "style", "iframe", "object", "form", "svg", "math", "template",
            ]
            .into_iter()
            .collect(),
        )
        .clean(html)
        .to_string()
}

fn cleaner(cids: HashMap<String, String>, remote_images: Vec<String>) -> Builder<'static> {
    let mut builder = Builder::new();
    builder
        .tags(
            [
                "a",
                "abbr",
                "b",
                "blockquote",
                "br",
                "caption",
                "center",
                "code",
                "col",
                "colgroup",
                "dd",
                "div",
                "dl",
                "dt",
                "em",
                "font",
                "h1",
                "h2",
                "h3",
                "h4",
                "h5",
                "h6",
                "hr",
                "i",
                "img",
                "li",
                "ol",
                "p",
                "pre",
                "s",
                "small",
                "span",
                "strong",
                "sub",
                "sup",
                "table",
                "tbody",
                "td",
                "tfoot",
                "th",
                "thead",
                "tr",
                "u",
                "ul",
            ]
            .into_iter()
            .collect(),
        )
        .clean_content_tags(
            [
                "script", "style", "title", "iframe", "object", "form", "svg", "math", "template",
            ]
            .into_iter()
            .collect(),
        )
        .generic_attributes(
            [
                "dir", "lang", "title", "class", "id", "style", "align", "hidden",
            ]
            .into_iter()
            .collect(),
        )
        .tag_attributes(
            [
                ("a", ["href"].into_iter().collect()),
                ("ol", ["start"].into_iter().collect()),
                (
                    "img",
                    ["src", "alt", "width", "height"].into_iter().collect(),
                ),
                ("font", ["size", "face", "color"].into_iter().collect()),
                (
                    "table",
                    [
                        "width",
                        "height",
                        "cellpadding",
                        "cellspacing",
                        "border",
                        "bgcolor",
                        "role",
                    ]
                    .into_iter()
                    .collect(),
                ),
                ("tr", ["height", "bgcolor", "valign"].into_iter().collect()),
                (
                    "td",
                    ["width", "height", "bgcolor", "valign", "colspan", "rowspan"]
                        .into_iter()
                        .collect(),
                ),
                (
                    "th",
                    [
                        "width", "height", "bgcolor", "valign", "colspan", "rowspan", "scope",
                    ]
                    .into_iter()
                    .collect(),
                ),
            ]
            .into_iter()
            .collect(),
        )
        // Style values are parsed and applied through a second allowlist inside the sandbox.
        .filter_style_properties(
            [
                "background",
                "background-color",
                "color",
                "font",
                "font-family",
                "font-size",
                "font-style",
                "font-weight",
                "line-height",
                "letter-spacing",
                "text-align",
                "text-decoration",
                "text-transform",
                "vertical-align",
                "white-space",
                "overflow-wrap",
                "word-break",
                "padding",
                "padding-top",
                "padding-right",
                "padding-bottom",
                "padding-left",
                "margin",
                "margin-top",
                "margin-right",
                "margin-bottom",
                "margin-left",
                "border",
                "border-top",
                "border-right",
                "border-bottom",
                "border-left",
                "border-width",
                "border-style",
                "border-color",
                "border-radius",
                "border-collapse",
                "border-spacing",
                "width",
                "height",
                "min-width",
                "max-width",
                "min-height",
                "max-height",
                "display",
                "visibility",
                "float",
                "clear",
                "table-layout",
                "list-style-type",
            ]
            .into_iter()
            .collect(),
        )
        .url_schemes(["http", "https", "cid", "data"].into_iter().collect())
        .url_relative(UrlRelative::Deny)
        .attribute_filter(move |element, name, value| match (element, name) {
            ("a", "href") => web_url(value).map(|url| Cow::Owned(url.to_string())),
            ("img", "src") => {
                if let Some(cid) = value
                    .strip_prefix("cid:")
                    .or_else(|| value.strip_prefix("CID:"))
                {
                    let decoded = percent_decode_str(cid).decode_utf8().ok()?;
                    cids.get(decoded.trim_matches(['<', '>']))
                        .cloned()
                        .map(Cow::Owned)
                } else if value.starts_with("data:") {
                    embedded_data_url(value).map(Cow::Owned)
                } else {
                    let url = remote_url(value)?;
                    remote_images
                        .iter()
                        .position(|image| image == url.as_str())
                        .map(|index| Cow::Owned(format!("cid:mailo-remote-{index}")))
                }
            }
            _ => Some(Cow::Borrowed(value)),
        });
    builder
}

pub fn web_url(value: &str) -> Option<Url> {
    let compact: String = value.trim().chars().filter(|ch| !matches!(ch, '\r' | '\n' | '\t')).collect();
    if compact.is_empty() || compact.len() > 16_384 {
        return None;
    }
    let normalized = if let Some(rest) = compact.strip_prefix("//") {
        Cow::Owned(format!("https://{rest}"))
    } else if compact.len() >= 4 && compact[..4].eq_ignore_ascii_case("www.") {
        Cow::Owned(format!("https://{compact}"))
    } else {
        Cow::Borrowed(compact.as_str())
    };
    let url = Url::parse(&normalized).ok()?;
    (matches!(url.scheme(), "https" | "http")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

pub fn from_message(raw: &str, mail: &Message<'_>) -> Option<FormattedMail> {
    if raw.len() > MAX_HTML_BYTES {
        return None;
    }
    let mut bytes_used = 0;
    let cids = mail
        .parts
        .iter()
        .filter_map(|part| {
            let cid = part.content_id()?;
            let bytes = part.contents();
            if bytes_used + bytes.len() > 2 * 1024 * 1024 {
                return None;
            }
            let data = data_image(bytes)?;
            bytes_used += bytes.len();
            Some((cid.trim_matches(['<', '>']).to_owned(), data))
        })
        .collect();
    render(raw, cids)
}

pub fn sample() -> Option<FormattedMail> {
    let image = data_image(include_bytes!("../../src/assets/courtyard.jpg"))?;
    render(
        include_str!("../../src/sample-letter.html"),
        HashMap::from([("mailo-courtyard".into(), image)]),
    )
}

fn render(raw: &str, cids: HashMap<String, String>) -> Option<FormattedMail> {
    if raw.len() > MAX_HTML_BYTES {
        return None;
    }
    let document = Document::from(raw);
    document.select("title, .preheader_nonvisible").remove();
    let body = document.select_single("body");
    for link in &document.select("body a[href]") {
        if let Some(url) = link.attr("href").and_then(|href| web_url(&href)) {
            link.set_attr("href", url.as_str());
        }
    }
    let mut remote_images = Vec::new();
    for image in &document.select("body img[src]") {
        if let Some(url) = image.attr("src").and_then(|src| remote_url(&src)) {
            if !remote_images
                .iter()
                .any(|existing| existing == url.as_str())
            {
                remote_images.push(url.to_string());
                if remote_images.len() == 24 {
                    break;
                }
            }
        }
    }
    let html = cleaner(cids, remote_images.clone())
        .clean(&body.inner_html())
        .to_string();
    if html.trim().is_empty() || html.len() > MAX_RENDERED_BYTES {
        return None;
    }
    let mut styles = String::new();
    for element in &document.select("style") {
        let content = element.text();
        if content.len() + styles.len() > MAX_STYLE_BYTES {
            break;
        }
        styles.push_str(&content);
        styles.push('\n');
    }
    Some(FormattedMail {
        html,
        styles,
        remote_images,
        body_style: body.attr_or("style", "").chars().take(4096).collect(),
        body_class: body.attr_or("class", "").chars().take(1024).collect(),
        body_background: body.attr_or("bgcolor", "").chars().take(64).collect(),
    })
}

pub fn read_cached(value: String) -> FormattedMail {
    serde_json::from_str(&value).unwrap_or_else(|_| FormattedMail {
        html: value,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mail_parser::MessageParser;

    #[test]
    fn outgoing_rich_text_keeps_only_email_formatting_and_web_links() {
        let html = clean_outgoing(
            r#"<div style="background:red"><strong>Bold</strong><ul><li>Item</li></ul>
            <a href="https://example.com" onclick="alert(1)">Example</a>
            <a href="javascript:alert(1)">Unsafe</a><a href="/relative">Relative</a>
            <font face="Georgia" size="5">Sized text</font>
            <img src="https://example.net/tracker"><script>Script body</script></div>"#,
        );
        assert!(html.contains("<strong>Bold</strong>"));
        assert!(html.contains("<ul><li>Item</li></ul>"));
        assert!(html.contains(r#"<font face="Georgia" size="5">Sized text</font>"#));
        assert!(html.contains(r#"href="https://example.com""#));
        for removed in [
            "style",
            "onclick",
            "javascript",
            "tracker",
            "/relative",
            "Script body",
        ] {
            assert!(!html.contains(removed), "{removed} survived cleaning");
        }
    }

    #[test]
    fn keeps_email_document_titles_and_hidden_preheaders_out_of_the_reader() {
        let rendered = render(
            r#"<html><head><title>Email from Example</title><style>.preheader_nonvisible {display:none}</style></head>
            <body><div class="preheader_nonvisible">Inbox preview only</div><div hidden>Hidden metadata</div>
            <img src="https://example.com/logo.png"><div><h2>Visible heading</h2><p>Visible content</p></div></body></html>"#,
            HashMap::new(),
        ).unwrap();
        assert!(!rendered.html.contains("Email from Example"));
        assert!(!rendered.html.contains("Inbox preview only"));
        assert!(rendered
            .html
            .contains(r#"<div hidden="">Hidden metadata</div>"#));
        assert!(rendered.html.contains("<h2>Visible heading</h2>"));
        assert_eq!(rendered.remote_images, ["https://example.com/logo.png"]);
    }

    #[test]
    fn keeps_newsletter_layout_and_only_absolute_web_links() {
        let rendered = render(
            r##"<html><head><style>.card { padding: 20px }</style></head>
            <body bgcolor="#ffffff" style="color:#222">
            <h2>Tea notes</h2><table cellpadding="8"><tr><td class="card" colspan="2" style="color:red; background:#fff"><strong>Sencha</strong></td></tr></table>
            <a href="https://example.com/tea">Details</a><a href="/relative">Relative</a></body></html>"##,
            HashMap::new(),
        ).unwrap();
        assert!(rendered.html.contains("<h2>Tea notes</h2>"));
        assert!(rendered.html.contains(r#"class="card""#));
        assert!(rendered.html.contains(r#"cellpadding="8""#));
        assert!(rendered.html.contains("color:red"));
        assert!(rendered.html.contains(r#"href="https://example.com/tea""#));
        assert!(!rendered.html.contains(r#"href="/relative""#));
        assert!(rendered.styles.contains(".card"));
        assert_eq!(rendered.body_background, "#ffffff");
    }

    #[test]
    fn embeds_mime_images_and_keeps_remote_sources_out_of_live_markup() {
        let image = include_bytes!("../../src/assets/courtyard.jpg");
        use base64::{engine::general_purpose::STANDARD, Engine};
        let raw = format!(concat!(
            "From: fixture@example.org\r\nMIME-Version: 1.0\r\n",
            "Content-Type: multipart/related; boundary=mailo\r\n\r\n",
            "--mailo\r\nContent-Type: text/html\r\n\r\n",
            "<img src=\"cid:photo%40fixture\"><img src=\"https://example.com/logo.png\">",
            "<img src=\"data:image/svg+xml;base64,AAAA\"><p onclick=\"false\">Text</p><script>hidden</script>\r\n",
            "--mailo\r\nContent-Type: image/jpeg\r\nContent-ID: <photo@fixture>\r\n",
            "Content-Transfer-Encoding: base64\r\n\r\n{}\r\n--mailo--\r\n"
        ), STANDARD.encode(image));
        let mail = MessageParser::default().parse(raw.as_bytes()).unwrap();
        let html = mail.html_part(0).unwrap().text_contents().unwrap();
        let rendered = from_message(html, &mail).unwrap();
        assert!(rendered.html.contains("data:image/jpeg;base64,"));
        assert!(rendered.html.contains("cid:mailo-remote-0"));
        assert_eq!(rendered.remote_images, ["https://example.com/logo.png"]);
        for value in [
            "example.com/logo",
            "onclick",
            "image/svg",
            "<script",
            "hidden",
        ] {
            assert!(!rendered.html.contains(value), "{value} survived cleaning");
        }
    }

    #[test]
    fn web_url_accepts_trimmed_protocol_relative_and_long_tracking_links() {
        assert_eq!(
            web_url("  https://example.com/path?a=1&b=2  ").unwrap().as_str(),
            "https://example.com/path?a=1&b=2"
        );
        assert_eq!(
            web_url("//example.com/track").unwrap().as_str(),
            "https://example.com/track"
        );
        let long_tracking = format!("https://example.com/r?token={}", "a".repeat(5000));
        assert!(web_url(&long_tracking).is_some());
        assert!(web_url("javascript:alert(1)").is_none());
    }
}
