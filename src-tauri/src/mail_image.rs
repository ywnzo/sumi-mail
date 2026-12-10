use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{blocking::Client, header::LOCATION, redirect::Policy};
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs};
use std::time::Duration;
use tauri::Url;

const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMAGE_PIXELS: usize = 12_000_000;
const ERROR: &str = "This image couldn’t be loaded.";

pub fn remote_url(value: &str) -> Option<Url> {
    let url = crate::mail_html::web_url(value)?;
    (url.scheme() == "https" && url.port_or_known_default() == Some(443)).then_some(url)
}

pub fn data_image(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let kind = match imagesize::image_type(bytes).ok()? {
        imagesize::ImageType::Png => "png",
        imagesize::ImageType::Jpeg => "jpeg",
        imagesize::ImageType::Gif => "gif",
        imagesize::ImageType::Webp => "webp",
        _ => return None,
    };
    let size = imagesize::blob_size(bytes).ok()?;
    if size.width == 0
        || size.height == 0
        || size.width.checked_mul(size.height)? > MAX_IMAGE_PIXELS
    {
        return None;
    }
    Some(format!(
        "data:image/{kind};base64,{}",
        STANDARD.encode(bytes)
    ))
}

pub fn embedded_data_url(input: &str) -> Option<String> {
    let (header, encoded) = input.split_once(',')?;
    if !matches!(
        header,
        "data:image/png;base64"
            | "data:image/jpeg;base64"
            | "data:image/gif;base64"
            | "data:image/webp;base64"
    ) || encoded.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4
    {
        return None;
    }
    data_image(&STANDARD.decode(encoded).ok()?)
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_ipv4(ip),
        IpAddr::V6(ip) => {
            if let Some(ip) = ip.to_ipv4_mapped() {
                return public_ipv4(ip);
            }
            let segments = ip.segments();
            // Global unicast only. Exclude documentation and transition ranges.
            segments[0] & 0xe000 == 0x2000
                && segments[0] != 0x2002
                && !(segments[0] == 0x2001 && (segments[1] < 0x0200 || segments[1] == 0x0db8))
                && !(segments[0] == 0x3fff && segments[1] < 0x1000)
        }
    }
}

fn public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_documentation()
        || a == 0
        || a >= 224
        || a == 192 && b == 0 && c == 0
        || a == 100 && (64..=127).contains(&b)
        || a == 198 && (18..=19).contains(&b))
}

fn public_addresses(url: &Url) -> Option<Vec<SocketAddr>> {
    let host = url.host_str()?.trim_matches(['[', ']']);
    let addresses: Vec<_> = (host, 443).to_socket_addrs().ok()?.take(24).collect();
    if addresses.is_empty() || addresses.iter().any(|address| !public_ip(address.ip())) {
        return None;
    }
    Some(addresses)
}

pub fn download(initial: &str) -> Result<String, String> {
    let bytes = download_bytes(initial, MAX_IMAGE_BYTES, None)?;
    data_image(&bytes).ok_or_else(|| ERROR.into())
}

pub(crate) fn download_bytes(
    initial: &str,
    limit: usize,
    accept: Option<&str>,
) -> Result<Vec<u8>, String> {
    let mut url = remote_url(initial).ok_or(ERROR)?;
    for _ in 0..4 {
        let host = url.host_str().ok_or(ERROR)?;
        let addresses = public_addresses(&url).ok_or(ERROR)?;
        let mut builder = Client::builder()
            .no_proxy()
            .referer(false)
            .https_only(true)
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(7));
        if host.trim_matches(['[', ']']).parse::<IpAddr>().is_err() {
            builder = builder.resolve_to_addrs(host, &addresses);
        }
        let client = builder.build().map_err(|_| ERROR)?;
        let mut request = client.get(url.clone());
        if let Some(accept) = accept {
            request = request.header(reqwest::header::ACCEPT, accept);
        }
        let response = request.send().map_err(|_| ERROR)?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(LOCATION)
                .ok_or(ERROR)?
                .to_str()
                .map_err(|_| ERROR)?;
            let target = url.join(location).map_err(|_| ERROR)?;
            url = remote_url(target.as_str()).ok_or(ERROR)?;
            continue;
        }
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|size| size > limit as u64)
        {
            return Err(ERROR.into());
        }
        let mut bytes = Vec::new();
        response
            .take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ERROR)?;
        return (bytes.len() <= limit)
            .then_some(bytes)
            .ok_or_else(|| ERROR.into());
    }
    Err(ERROR.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_https_image_hosts_can_be_contacted() {
        for value in [
            "127.0.0.1",
            "10.1.1.9",
            "169.254.169.254",
            "100.64.1.2",
            "224.1.2.3",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::1",
            "2002:7f00:1::1",
            "2001:db8::1",
        ] {
            assert!(!public_ip(value.parse().unwrap()), "{value}");
        }
        assert!(public_ip("8.8.8.8".parse().unwrap()));
        assert!(public_ip("2606:4700:4700::1111".parse().unwrap()));
        assert!(remote_url("https://example.com/image.jpg").is_some());
        assert!(remote_url("http://example.com/image.jpg").is_none());
        assert!(remote_url("https://example.com:8443/image.jpg").is_none());
        assert!(public_addresses(&remote_url("https://127.0.0.1/img").unwrap()).is_none());
    }

    #[test]
    fn only_bounded_raster_bytes_become_image_data_urls() {
        assert!(data_image(include_bytes!("../../src/assets/courtyard.jpg"))
            .unwrap()
            .starts_with("data:image/jpeg;base64,"));
        assert!(data_image(b"<svg xmlns='http://www.w3.org/2000/svg'/>").is_none());
        assert!(data_image(&vec![0; MAX_IMAGE_BYTES + 1]).is_none());
    }
}
