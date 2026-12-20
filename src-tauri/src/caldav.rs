use crate::{
    credentials,
    store::{db_error, Account, Result},
};
use chrono::{NaiveDate, NaiveDateTime};
use reqwest::{
    blocking::{Client, Response},
    redirect::Policy,
    Method, StatusCode, Url,
};
use roxmltree::{Document, Node};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{io::Read, time::Duration};

const DAV: &str = "DAV:";
const CAL: &str = "urn:ietf:params:xml:ns:caldav";
const APPLE_ICAL: &str = "http://apple.com/ns/ical/";
const PROPS: &str = r#"<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/"><D:prop><D:displayname/><D:resourcetype/><D:current-user-principal/><D:current-user-privilege-set/><C:calendar-home-set/><C:supported-calendar-component-set/><A:calendar-color/></D:prop></D:propfind>"#;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub server: String,
    pub username: String,
    pub use_mail_password: bool,
    #[serde(default)]
    pub google: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarConnection {
    pub id: String,
    #[serde(flatten)]
    pub settings: Settings,
}

#[derive(Clone, Serialize)]
pub struct Calendar {
    url: String,
    name: String,
    writable: bool,
    #[serde(skip)]
    color: Option<String>,
    #[serde(skip)]
    events: bool,
    #[serde(skip)]
    tasks: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    title: String,
    list: String,
    calendar: String,
    resource: String,
    etag: String,
    editable: bool,
    due: Option<String>,
    due_zone: String,
    completed: bool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum TaskChange {
    Create {
        id: String,
        title: String,
        day: Option<String>,
    },
    Edit {
        resource: String,
        etag: String,
        title: Option<String>,
        day: Option<String>,
    },
    Complete {
        resource: String,
        etag: String,
        completed: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    resource: String,
    etag: String,
    title: String,
    description: String,
    location: String,
    color: Option<String>,
    start: String,
    end: String,
    start_zone: String,
    end_zone: String,
    all_day: bool,
    recurring: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventInput {
    pub resource: Option<String>,
    pub etag: Option<String>,
    pub title: String,
    pub description: String,
    pub location: String,
    pub start: String,
    pub end: String,
    pub all_day: bool,
    #[serde(default)]
    pub series: bool,
    pub repeat: Option<String>,
}

pub struct DavClient {
    http: Client,
    origin: Url,
    username: String,
    password: String,
    bearer: bool,
}

fn local_key(account: &str) -> Result<credentials::Entry> {
    credentials::Entry::new("app.mailo.desktop.caldav", account)
        .map_err(|_| "Couldn’t open calendar credentials.".into())
}

pub fn settings(db: &Connection, account: &str) -> Result<Option<Settings>> {
    let json: Option<String> = db
        .query_row(
            "SELECT json FROM calendar_connections WHERE account=?1",
            [account],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    json.map(|value| {
        serde_json::from_str(&value).map_err(|_| "Calendar settings couldn’t be read.".into())
    })
    .transpose()
}

pub fn connections(db: &Connection, account: &str) -> Result<Vec<CalendarConnection>> {
    let prefix = format!("{account}::cal::%");
    let mut stmt = db
        .prepare(
            "SELECT account, json FROM calendar_connections \
             WHERE account=?1 OR account LIKE ?2 \
             ORDER BY CASE WHEN account=?1 THEN 0 ELSE 1 END, account ASC",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map(params![account, prefix], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(db_error)?;
    let mut items = Vec::new();
    for row in rows {
        let (id, json) = row.map_err(db_error)?;
        if let Ok(settings) = serde_json::from_str::<Settings>(&json) {
            items.push(CalendarConnection { id, settings });
        }
    }
    Ok(items)
}

fn resolve_connection_id(
    db: &Connection,
    account_id: &str,
    requested: Option<&str>,
) -> Result<String> {
    let prefix = format!("{account_id}::cal::");
    match requested {
        None => Ok(account_id.to_owned()),
        Some("new") => {
            if settings(db, account_id)?.is_none() {
                Ok(account_id.to_owned())
            } else {
                Ok(format!("{prefix}{}", uuid::Uuid::new_v4().simple()))
            }
        }
        Some(id) if id == account_id || id.starts_with(&prefix) => Ok(id.to_owned()),
        Some(_) => Err("Invalid calendar connection identifier.".into()),
    }
}

fn validate_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.query().is_none()
}

impl DavClient {
    fn new(settings: &Settings, password: String) -> Result<Self> {
        let origin =
            Url::parse(settings.server.trim()).map_err(|_| "Enter a valid HTTPS CalDAV URL.")?;
        if !validate_url(&origin) {
            return Err(
                "Use an HTTPS CalDAV URL without credentials, a query, or a fragment.".into(),
            );
        }
        let http = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| "Couldn’t initialize CalDAV.")?;
        Ok(Self {
            http,
            origin,
            username: settings.username.clone(),
            password,
            bearer: settings.google,
        })
    }

    fn href(&self, base: &Url, href: &str) -> Result<Url> {
        let url = base
            .join(href.trim())
            .map_err(|_| "The server returned an invalid calendar address.")?;
        if !validate_url(&url) || url.origin() != self.origin.origin() {
            return Err("Calendar credentials stay on the configured host. Enter your provider’s final CalDAV URL.".into());
        }
        Ok(url)
    }

    fn request(
        &self,
        method: &str,
        url: &Url,
        body: Option<&str>,
        headers: &[(&str, &str)],
    ) -> Result<Response> {
        let method = Method::from_bytes(method.as_bytes()).map_err(|_| "Invalid CalDAV method.")?;
        let mut url = self.href(&self.origin, url.as_str())?;
        for _ in 0..4 {
            let request = self.http.request(method.clone(), url.clone());
            let mut request = if self.bearer {
                request.bearer_auth(&self.password)
            } else {
                request.basic_auth(&self.username, Some(&self.password))
            };
            for (name, value) in headers {
                request = request.header(*name, *value);
            }
            if let Some(value) = body {
                request = request.body(value.to_owned());
            }
            let response = request
                .send()
                .map_err(|_| "Couldn’t reach the CalDAV server over HTTPS.")?;
            if !response.status().is_redirection() || response.status() == StatusCode::NOT_MODIFIED
            {
                return Ok(response);
            }
            if !matches!(method.as_str(), "PROPFIND" | "REPORT" | "GET") {
                return Err(
                    "The calendar server redirected a write. Refresh the calendar and retry."
                        .into(),
                );
            }
            let location = response
                .headers()
                .get("location")
                .and_then(|value| value.to_str().ok())
                .ok_or("The calendar server returned an incomplete redirect.")?;
            url = self.href(&url, location)?;
        }
        Err("The calendar server redirected too many times.".into())
    }

    fn props(&self, url: &Url, depth: &str) -> Result<(Url, String)> {
        let response = self.request(
            "PROPFIND",
            url,
            Some(PROPS),
            &[
                ("depth", depth),
                ("content-type", "application/xml; charset=utf-8"),
            ],
        )?;
        let address = response.url().clone();
        Ok((address, response_text(success(response)?)?))
    }

    pub fn calendars(&self) -> Result<Vec<Calendar>> {
        Ok(self
            .discover()?
            .into_iter()
            .filter(|list| list.events)
            .collect())
    }

    fn discover(&self) -> Result<Vec<Calendar>> {
        let starting = if self.origin.path() == "/" {
            self.href(&self.origin, "/.well-known/caldav")?
        } else {
            self.origin.clone()
        };
        let (base, xml) = self.props(&starting, "0").or_else(|error| {
            if starting != self.origin && error == "The calendar resource was not found." {
                self.props(&self.origin, "0")
            } else {
                Err(error)
            }
        })?;
        let doc = parse_xml(&xml)?;
        if let Some(calendars) = self
            .collections(&base, &doc)
            .filter(|items| !items.is_empty())
        {
            return Ok(calendars);
        }
        let mut homes = property_hrefs(&doc, CAL, "calendar-home-set");
        let mut home_base = base.clone();
        let principal_xml;
        let principal_doc;
        if homes.is_empty() {
            if let Some(principal) = property_hrefs(&doc, DAV, "current-user-principal").first() {
                let (principal_url, xml) = self.props(&self.href(&base, principal)?, "0")?;
                home_base = principal_url;
                principal_xml = xml;
                principal_doc = parse_xml(&principal_xml)?;
                homes = property_hrefs(&principal_doc, CAL, "calendar-home-set");
            }
        }
        let urls: Vec<Url> = if homes.is_empty() {
            vec![base]
        } else {
            homes
                .iter()
                .filter_map(|href| self.href(&home_base, href).ok())
                .take(8)
                .collect()
        };
        let mut calendars = Vec::new();
        for url in urls {
            let (base, xml) = self.props(&url, "1")?;
            calendars.extend(
                self.collections(&base, &parse_xml(&xml)?)
                    .unwrap_or_default(),
            );
        }
        calendars.sort_by(|a, b| a.name.cmp(&b.name).then(a.url.cmp(&b.url)));
        calendars.dedup_by(|a, b| a.url == b.url);
        if calendars.is_empty() {
            return Err("No calendars or task lists were found at this CalDAV URL.".into());
        }
        Ok(calendars)
    }

    fn collections(&self, base: &Url, document: &Document<'_>) -> Option<Vec<Calendar>> {
        let mut calendars = Vec::new();
        for response in document
            .root_element()
            .children()
            .filter(|n| n.has_tag_name((DAV, "response")))
        {
            if !prop(response, DAV, "resourcetype").is_some_and(|node| {
                node.children()
                    .any(|child| child.has_tag_name((CAL, "calendar")))
            }) {
                continue;
            }
            let components = prop(response, CAL, "supported-calendar-component-set");
            let supports = |name| {
                components.is_none_or(|node| {
                    node.children().any(|child| {
                        child
                            .attribute("name")
                            .is_some_and(|component| component.eq_ignore_ascii_case(name))
                    })
                })
            };
            let events = supports("VEVENT");
            let tasks = supports("VTODO");
            if !events && !tasks {
                continue;
            }
            let Some(href) = child(response, DAV, "href").and_then(|node| node.text()) else {
                continue;
            };
            let Ok(url) = self.href(base, href) else {
                continue;
            };
            let name = prop(response, DAV, "displayname")
                .and_then(|node| node.text())
                .filter(|name| !name.trim().is_empty())
                .unwrap_or("Calendar")
                .chars()
                .take(200)
                .collect();
            let writable = prop(response, DAV, "current-user-privilege-set").is_none_or(|node| {
                node.descendants().any(|child| {
                    child.has_tag_name((DAV, "write"))
                        || child.has_tag_name((DAV, "write-content"))
                        || child.has_tag_name((DAV, "all"))
                })
            });
            calendars.push(Calendar {
                url: url.into(),
                name,
                writable,
                color: prop(response, APPLE_ICAL, "calendar-color")
                    .and_then(|node| node.text())
                    .and_then(calendar_color),
                events,
                tasks,
            });
            if calendars.len() >= 100 {
                break;
            }
        }
        Some(calendars)
    }

    pub fn events(&self, calendar: &str, start: &str, end: &str) -> Result<Vec<Event>> {
        if !is_utc(start) || !is_utc(end) || start >= end {
            return Err("Choose a valid calendar date range.".into());
        }
        let url = self.href(&self.origin, calendar)?;
        let make_query = |expand: bool| {
            let data = if expand {
                format!("<C:calendar-data><C:expand start=\"{start}\" end=\"{end}\"/></C:calendar-data>")
            } else {
                "<C:calendar-data/>".into()
            };
            format!(
                r#"<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/>{data}</D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="{start}" end="{end}"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>"#
            )
        };
        let headers = [
            ("depth", "1"),
            ("content-type", "application/xml; charset=utf-8"),
        ];
        let response = self.request("REPORT", &url, Some(&make_query(true)), &headers)?;
        let response = if matches!(response.status().as_u16(), 400 | 403 | 415 | 422 | 501) {
            self.request("REPORT", &url, Some(&make_query(false)), &headers)?
        } else {
            response
        };
        let base = response.url().clone();
        let xml = response_text(success(response)?)?;
        let doc = parse_xml(&xml)?;
        let mut events = Vec::new();
        for response in doc
            .root_element()
            .children()
            .filter(|node| node.has_tag_name((DAV, "response")))
        {
            let Some(href) = child(response, DAV, "href").and_then(|node| node.text()) else {
                continue;
            };
            let Ok(resource) = self.href(&base, href) else {
                continue;
            };
            let Some(data) = prop(response, CAL, "calendar-data").and_then(|node| node.text())
            else {
                continue;
            };
            let etag = prop(response, DAV, "getetag")
                .and_then(|node| node.text())
                .unwrap_or_default();
            for component in vevents(&unfold(data)) {
                if let Some(event) = read_event(&component, resource.as_str(), etag) {
                    events.push(event);
                }
                if events.len() >= 10_000 {
                    return Err(
                        "Too many events in this range. Choose a smaller date range.".into(),
                    );
                }
            }
        }
        Ok(events)
    }

    pub fn agenda_week(&self, start: &str, end: &str) -> Result<AgendaWeek> {
        let start_date = NaiveDateTime::parse_from_str(start, "%Y%m%dT%H%M%SZ").ok();
        let end_date = NaiveDateTime::parse_from_str(end, "%Y%m%dT%H%M%SZ").ok();
        if !is_utc(start)
            || !is_utc(end)
            || start >= end
            || end_date
                .zip(start_date)
                .is_none_or(|(end, start)| end - start > chrono::Duration::days(8))
        {
            return Err("Choose a valid Agenda date range.".into());
        }
        let calendars = self.discover()?;
        let mut result = AgendaWeek {
            schedule: TaskLists {
                tasks: Vec::new(),
                lists: Vec::new(),
                skipped: 0,
            },
            events: Vec::new(),
            skipped_events: 0,
        };
        for calendar in calendars.iter().filter(|calendar| calendar.events) {
            match self.events(&calendar.url, start, end) {
                Ok(events) => result
                    .events
                    .extend(events.into_iter().map(|event| AgendaEvent {
                        list: calendar.name.clone(),
                        calendar_color: calendar.color.clone(),
                        event,
                    })),
                Err(_) => result.skipped_events += 1,
            }
        }
        if !self.bearer {
            result.schedule = self.task_lists(calendars)?;
        }
        Ok(result)
    }

    fn task_lists(&self, calendars: Vec<Calendar>) -> Result<TaskLists> {
        const QUERY: &str = r#"<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VTODO"/></C:comp-filter></C:filter></C:calendar-query>"#;
        let mut result = TaskLists {
            tasks: Vec::new(),
            lists: Vec::new(),
            skipped: 0,
        };
        for calendar in calendars.into_iter().filter(|list| list.tasks) {
            let url = self.href(&self.origin, &calendar.url)?;
            let response = self.request(
                "REPORT",
                &url,
                Some(QUERY),
                &[
                    ("depth", "1"),
                    ("content-type", "application/xml; charset=utf-8"),
                ],
            );
            match response.and_then(success).and_then(response_text) {
                Ok(xml) => {
                    let doc = match parse_xml(&xml) {
                        Ok(doc) => doc,
                        Err(_) => {
                            result.skipped += 1;
                            continue;
                        }
                    };
                    for response in doc
                        .root_element()
                        .children()
                        .filter(|node| node.has_tag_name((DAV, "response")))
                    {
                        let Some(data) =
                            prop(response, CAL, "calendar-data").and_then(|node| node.text())
                        else {
                            continue;
                        };
                        let Some(resource) = child(response, DAV, "href")
                            .and_then(|node| node.text())
                            .and_then(|href| self.object_resource(&calendar.url, href).ok())
                        else {
                            continue;
                        };
                        let etag = prop(response, DAV, "getetag")
                            .and_then(|node| node.text())
                            .unwrap_or_default();
                        let lines = unfold(data);
                        let components = components(&lines, "VTODO");
                        let editable =
                            calendar.writable && strong_task_etag(etag) && components.len() == 1;
                        result.tasks.extend(components.iter().filter_map(|item| {
                            let mut task = read_task(item, &calendar.name)?;
                            task.calendar.clone_from(&calendar.url);
                            task.resource = resource.to_string();
                            task.etag = etag.into();
                            task.editable = editable && task.editable;
                            Some(task)
                        }));
                        if result.tasks.len() > 10_000 {
                            return Err("The CalDAV account has more than 10,000 tasks.".into());
                        }
                    }
                    result.lists.push(calendar);
                }
                Err(_) => result.skipped += 1,
            }
        }
        result.tasks.sort_by(|a, b| {
            a.completed
                .cmp(&b.completed)
                .then_with(|| a.due.is_none().cmp(&b.due.is_none()))
                .then(a.due.cmp(&b.due))
                .then(a.title.cmp(&b.title))
        });
        Ok(result)
    }

    pub fn change_task(&self, calendar: &str, change: TaskChange) -> Result<()> {
        let calendar_url = self.href(&self.origin, calendar)?;
        if !self
            .discover()?
            .into_iter()
            .any(|list| list.tasks && list.writable && list.url == calendar_url.as_str())
        {
            return Err("Choose a writable CalDAV task list.".into());
        }
        match change {
            TaskChange::Create { id, title, day } => {
                let uid = uuid::Uuid::parse_str(&id).map_err(|_| "Invalid new task identifier.")?;
                let resource = format!("{}/{}.ics", calendar_url.path().trim_end_matches('/'), uid);
                let url = self.object_resource(calendar, &resource)?;
                let source = format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Sumi//CalDAV//EN\r\nBEGIN:VTODO\r\nUID:{uid}\r\nSTATUS:NEEDS-ACTION\r\nEND:VTODO\r\nEND:VCALENDAR\r\n");
                let document = change_task_document(&source, Some(&title), day.as_deref(), None)?;
                self.put_task(&url, &document, ("if-none-match", "*"))
            }
            TaskChange::Edit {
                resource,
                etag,
                title,
                day,
            } => {
                let url = self.object_resource(calendar, &resource)?;
                let source = self.load_task(&url, &etag)?;
                let document =
                    change_task_document(&source, title.as_deref(), day.as_deref(), None)?;
                self.put_task(&url, &document, ("if-match", &etag))
            }
            TaskChange::Complete {
                resource,
                etag,
                completed,
            } => {
                let url = self.object_resource(calendar, &resource)?;
                let source = self.load_task(&url, &etag)?;
                let document = change_task_document(&source, None, None, Some(completed))?;
                self.put_task(&url, &document, ("if-match", &etag))
            }
        }
    }

    fn load_task(&self, url: &Url, etag: &str) -> Result<String> {
        if !strong_task_etag(etag) {
            return Err(
                "The task needs a server version before it can be edited. Refresh Agenda.".into(),
            );
        }
        let response = task_response(self.request("GET", url, None, &[("if-match", etag)])?)?;
        if response
            .headers()
            .get("etag")
            .and_then(|header| header.to_str().ok())
            .is_some_and(|remote| remote != etag)
        {
            return Err("This task changed on the server. Refresh Agenda and try again.".into());
        }
        response_text(response)
    }

    fn put_task(&self, url: &Url, document: &str, condition: (&str, &str)) -> Result<()> {
        let response = self.request(
            "PUT",
            url,
            Some(document),
            &[("content-type", "text/calendar; charset=utf-8"), condition],
        )?;
        task_response(response)?;
        Ok(())
    }

    fn object_resource(&self, calendar: &str, resource: &str) -> Result<Url> {
        let base = self.href(&self.origin, calendar)?;
        let url = self.href(&base, resource)?;
        let prefix = format!("{}/", base.path().trim_end_matches('/'));
        let path = url.path().strip_prefix(&prefix).unwrap_or_default();
        if path.is_empty()
            || path.contains('/')
            || path.to_ascii_lowercase().contains("%2f")
            || path.to_ascii_lowercase().contains("%5c")
        {
            return Err("The item address is outside the selected calendar.".into());
        }
        Ok(url)
    }

    fn load_editable(&self, url: &Url, etag: &str, series: bool) -> Result<String> {
        if etag.is_empty() || etag == "*" || etag.len() > 512 {
            return Err("The server did not supply a usable event version. Refresh first.".into());
        }
        let response = success(self.request("GET", url, None, &[("if-match", etag)])?)?;
        if response
            .headers()
            .get("etag")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|remote| remote != etag)
        {
            return Err("This event changed on the server. Refresh and try again.".into());
        }
        let text = response_text(response)?;
        let lines = unfold(&text);
        let events = vevents(&lines);
        if !lines
            .first()
            .is_some_and(|line| line.eq_ignore_ascii_case("BEGIN:VCALENDAR"))
            || events.len() != 1
        {
            return Err(
                "This event has individual exceptions and can only be viewed in Sumi.".into(),
            );
        }
        let properties: Vec<_> = events[0].iter().map(|line| property_name(line)).collect();
        if properties
            .iter()
            .any(|name| matches!(name.as_str(), "RECURRENCE-ID" | "RDATE" | "EXDATE"))
        {
            return Err(
                "This event has individual exceptions and can only be viewed in Sumi.".into(),
            );
        }
        if properties.iter().any(|name| name == "RRULE") != series {
            return Err(
                "This event’s recurrence changed. Refresh and open the correct event or series."
                    .into(),
            );
        }
        Ok(text)
    }

    pub fn series(&self, calendar: &str, resource: &str, etag: &str) -> Result<Event> {
        let url = self.object_resource(calendar, resource)?;
        let text = self.load_editable(&url, etag, true)?;
        read_event(&vevents(&unfold(&text))[0], resource, etag)
            .ok_or_else(|| "The calendar series has no usable start date.".into())
    }

    pub fn save_event(&self, calendar: &str, event: EventInput) -> Result<()> {
        validate_event(&event)?;
        let calendar_url = self.href(&self.origin, calendar)?;
        let (url, source, conditional) = if let Some(resource) = &event.resource {
            let url = self.object_resource(calendar, resource)?;
            let etag = event.etag.as_deref().unwrap_or_default();
            let source = self.load_editable(&url, etag, event.series)?;
            (url, source, ("if-match", etag))
        } else {
            let uid = uuid::Uuid::new_v4().to_string();
            let url = self.href(
                &calendar_url,
                &format!("{}/{}.ics", calendar_url.path().trim_end_matches('/'), uid),
            )?;
            (url, format!("BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Sumi//CalDAV//EN\nBEGIN:VEVENT\nUID:{uid}\nEND:VEVENT\nEND:VCALENDAR"), ("if-none-match", "*"))
        };
        let body = write_event(&source, &event);
        success(self.request(
            "PUT",
            &url,
            Some(&body),
            &[
                ("content-type", "text/calendar; charset=utf-8"),
                conditional,
            ],
        )?)?;
        Ok(())
    }

    pub fn delete_event(
        &self,
        calendar: &str,
        resource: &str,
        etag: &str,
        series: bool,
    ) -> Result<()> {
        let url = self.object_resource(calendar, resource)?;
        self.load_editable(&url, etag, series)?;
        success(self.request("DELETE", &url, None, &[("if-match", etag)])?)?;
        Ok(())
    }
}

fn success(response: Response) -> Result<Response> {
    if response.status().is_success() {
        return Ok(response);
    }
    Err(match response.status().as_u16() {
        401 => "CalDAV sign-in failed. Check the calendar username and app password.",
        403 => "The server denied calendar access or the calendar is read-only.",
        404 => "The calendar resource was not found.",
        409 | 412 => "The event changed on the server. Refresh and try again.",
        429 => "The calendar server is busy. Wait before refreshing again.",
        _ => "The calendar server couldn’t complete the CalDAV request.",
    }
    .into())
}

fn response_text(response: Response) -> Result<String> {
    const MAX: u64 = 20 * 1024 * 1024;
    let mut data = Vec::new();
    response
        .take(MAX + 1)
        .read_to_end(&mut data)
        .map_err(|_| "The calendar response was interrupted.")?;
    if data.len() as u64 > MAX {
        return Err("The calendar response is too large.".into());
    }
    String::from_utf8(data).map_err(|_| "The calendar server returned invalid UTF-8.".into())
}

fn parse_xml(xml: &str) -> Result<Document<'_>> {
    let invalid = || "The server didn’t return a CalDAV multistatus response.".to_owned();
    let document = Document::parse(xml).map_err(|_| invalid())?;
    if !document.root_element().has_tag_name((DAV, "multistatus")) {
        return Err(invalid());
    }
    Ok(document)
}

fn child<'a, 'input>(
    node: Node<'a, 'input>,
    namespace: &str,
    tag: &str,
) -> Option<Node<'a, 'input>> {
    node.children()
        .find(|child| child.has_tag_name((namespace, tag)))
}

fn prop<'a, 'input>(
    response: Node<'a, 'input>,
    namespace: &str,
    tag: &str,
) -> Option<Node<'a, 'input>> {
    response
        .children()
        .filter(|node| node.has_tag_name((DAV, "propstat")))
        .filter(|node| {
            child(*node, DAV, "status")
                .and_then(|value| value.text())
                .is_some_and(|status| {
                    status
                        .split_whitespace()
                        .nth(1)
                        .is_some_and(|code| code.starts_with('2'))
                })
        })
        .filter_map(|node| child(node, DAV, "prop"))
        .find_map(|node| child(node, namespace, tag))
}

fn property_hrefs<'a>(doc: &'a Document<'_>, ns: &str, name: &str) -> Vec<&'a str> {
    doc.root_element()
        .children()
        .filter_map(|response| prop(response, ns, name))
        .flat_map(|node| node.children())
        .filter(|node| node.has_tag_name((DAV, "href")))
        .filter_map(|node| node.text())
        .collect()
}

fn unfold(text: &str) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix([' ', '\t']) {
            if let Some(last) = lines.last_mut() {
                last.push_str(rest);
            }
        } else {
            lines.push(line.to_owned());
        }
    }
    lines
}

fn vevents(lines: &[String]) -> Vec<Vec<&str>> {
    components(lines, "VEVENT")
}

fn components<'a>(lines: &'a [String], kind: &str) -> Vec<Vec<&'a str>> {
    let begin = format!("BEGIN:{kind}");
    let end = format!("END:{kind}");
    let mut depth = 0u32;
    let mut result = Vec::new();
    let mut current = Vec::new();
    for line in lines {
        if line.eq_ignore_ascii_case(&begin) && depth == 0 {
            depth = 1;
            current.clear();
        } else if depth > 0 {
            if line.eq_ignore_ascii_case(&end) && depth == 1 {
                result.push(std::mem::take(&mut current));
                depth = 0;
            } else if line.to_ascii_uppercase().starts_with("BEGIN:") {
                depth += 1;
            } else if line.to_ascii_uppercase().starts_with("END:") {
                depth -= 1;
            } else if depth == 1 {
                current.push(line.as_str());
            }
        }
    }
    result
}

fn property_name(line: &str) -> String {
    line.split([':', ';'])
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase()
}

fn unescape(value: &str) -> String {
    let mut result = String::new();
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            result.push(ch);
            continue;
        }
        match chars.next() {
            Some('n' | 'N') => result.push('\n'),
            Some(next) => result.push(next),
            None => result.push('\\'),
        }
    }
    result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgendaWeek {
    #[serde(flatten)]
    schedule: TaskLists,
    events: Vec<AgendaEvent>,
    skipped_events: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgendaEvent {
    #[serde(flatten)]
    event: Event,
    list: String,
    calendar_color: Option<String>,
}

#[derive(Serialize)]
pub struct TaskLists {
    tasks: Vec<Task>,
    lists: Vec<Calendar>,
    skipped: usize,
}

fn read_task(lines: &[&str], list: &str) -> Option<Task> {
    let prop = |name| {
        lines
            .iter()
            .find(|line| property_name(line) == name)
            .and_then(|line| line.split_once(':'))
    };
    let status = prop("STATUS").map_or("", |(_, status)| status.trim());
    if status.eq_ignore_ascii_case("CANCELLED") {
        return None;
    }
    let due = prop("DUE");
    let due_zone = due
        .and_then(|(key, _)| {
            key.split(';')
                .filter_map(|part| part.split_once('='))
                .find(|(name, _)| name.eq_ignore_ascii_case("TZID"))
        })
        .map_or_else(String::new, |(_, zone)| {
            zone.trim_matches('"').chars().take(120).collect()
        });
    Some(Task {
        title: prop("SUMMARY")
            .map(|(_, text)| unescape(text).chars().take(500).collect())
            .filter(|title: &String| !title.trim().is_empty())
            .unwrap_or_else(|| "Untitled task".into()),
        list: list.into(),
        calendar: String::new(),
        resource: String::new(),
        etag: String::new(),
        editable: standalone_task(lines),
        due: due.map(|(_, value)| value.chars().take(32).collect()),
        due_zone,
        completed: status.eq_ignore_ascii_case("COMPLETED")
            || prop("COMPLETED").is_some()
            || prop("PERCENT-COMPLETE").is_some_and(|(_, value)| value.trim() == "100"),
    })
}

fn standalone_task(lines: &[&str]) -> bool {
    lines.iter().any(|line| property_name(line) == "UID")
        && !lines.iter().any(|line| {
            matches!(
                property_name(line).as_str(),
                "RRULE" | "RDATE" | "EXDATE" | "EXRULE" | "RECURRENCE-ID"
            )
        })
        && !lines
            .iter()
            .any(|line| line.eq_ignore_ascii_case("STATUS:CANCELLED"))
}

fn strong_task_etag(etag: &str) -> bool {
    etag.len() <= 512
        && etag
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .is_some_and(|value| value.bytes().all(|byte| matches!(byte, b'!' | b'#'..=b'~')))
}

fn task_response(response: Response) -> Result<Response> {
    if matches!(response.status().as_u16(), 409 | 412) {
        return Err(
            "The task version conflicts with the server. Refresh Agenda before trying again."
                .into(),
        );
    }
    success(response)
}

fn change_task_document(
    source: &str,
    title: Option<&str>,
    day: Option<&str>,
    completed: Option<bool>,
) -> Result<String> {
    let source = unfold(source);
    let tasks = components(&source, "VTODO");
    if !source
        .first()
        .is_some_and(|line| line.eq_ignore_ascii_case("BEGIN:VCALENDAR"))
        || tasks.len() != 1
        || !standalone_task(&tasks[0])
    {
        return Err(
            "Recurring, cancelled, and combined task resources can only be viewed in Agenda."
                .into(),
        );
    }
    let properties = &tasks[0];
    let timestamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
    let mut updates = vec![
        format!("DTSTAMP:{timestamp}"),
        format!("LAST-MODIFIED:{timestamp}"),
    ];
    let mut replace = vec!["DTSTAMP", "LAST-MODIFIED"];
    if let Some(title) = title {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 500 || title.chars().any(char::is_control) {
            return Err("Enter a task title of up to 500 characters.".into());
        }
        replace.push("SUMMARY");
        updates.push(format!("SUMMARY:{}", escape_text(title)));
    }
    if let Some(day) = day {
        replace.extend(["DUE", "DURATION"]);
        if !day.is_empty() {
            updates.push(task_due(properties, day)?);
        } else if components(&source, "VALARM").iter().flatten().any(|line| {
            let parameters = line.split_once(':').map_or("", |(key, _)| key);
            property_name(line) == "TRIGGER"
                && parameters.split(';').any(|part| {
                    part.split_once('=').is_some_and(|(key, value)| {
                        key.eq_ignore_ascii_case("RELATED")
                            && value.trim_matches('"').eq_ignore_ascii_case("END")
                    })
                })
        }) {
            return Err("This task’s reminder needs a due date.".into());
        }
    }
    if let Some(completed) = completed {
        replace.extend(["STATUS", "PERCENT-COMPLETE", "COMPLETED"]);
        if completed {
            updates.extend([
                "STATUS:COMPLETED".into(),
                "PERCENT-COMPLETE:100".into(),
                format!("COMPLETED:{timestamp}"),
            ]);
        } else {
            updates.extend(["STATUS:NEEDS-ACTION".into(), "PERCENT-COMPLETE:0".into()]);
        }
    }
    let mut output = Vec::new();
    let mut depth = 0usize;
    for line in source {
        if line.eq_ignore_ascii_case("BEGIN:VTODO") && depth == 0 {
            depth = 1;
            output.push(line);
            output.append(&mut updates);
            continue;
        }
        if depth == 1 && replace.contains(&property_name(&line).as_str()) {
            continue;
        }
        if depth > 0 {
            let upper = line.to_ascii_uppercase();
            if upper.starts_with("BEGIN:") {
                depth += 1;
            }
            if upper.starts_with("END:") {
                depth -= 1;
            }
        }
        output.push(line);
    }
    Ok(fold_calendar_lines(&output))
}

fn task_due(properties: &[&str], date: &str) -> Result<String> {
    let Some(date) = NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .ok()
        .filter(|day| {
            day.format("%Y-%m-%d").to_string() == date
                && date.len() == 10
                && !date.starts_with("0000")
        })
    else {
        return Err("Choose a valid due date.".into());
    };
    let day = date.format("%Y%m%d").to_string();
    let property = |name| {
        properties
            .iter()
            .find(|line| property_name(line) == name)
            .and_then(|line| line.split_once(':'))
    };
    let start = property("DTSTART");
    // Preserve the time, timezone, and parameters of a timed due date.
    let (params, value) = match property("DUE").or(start) {
        Some((key, raw)) if raw.len() > 8 => {
            let suffix = raw
                .get(8..)
                .filter(|suffix| suffix.starts_with('T'))
                .ok_or("The task’s existing due time is invalid.")?;
            let params = key.split_once(';').map_or("", |(_, parameters)| parameters);
            (
                if params.is_empty() {
                    String::new()
                } else {
                    format!(";{params}")
                },
                day + suffix,
            )
        }
        _ => (";VALUE=DATE".into(), day),
    };
    if start.is_some_and(|(_, start)| start.len() == value.len() && value.as_str() <= start) {
        return Err("The due date must be after the task’s start.".into());
    }
    Ok(format!("DUE{params}:{value}"))
}

fn calendar_color(value: &str) -> Option<String> {
    let value = value.trim();
    if let Some(hex) = value.strip_prefix('#') {
        if matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            // The marker uses the color itself, independently of any calendar opacity.
            let rgb = if hex.len() <= 4 { &hex[..3] } else { &hex[..6] };
            return Some(format!("#{rgb}").to_ascii_lowercase());
        }
    } else if (3..=24).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_alphabetic())
    {
        return Some(value.to_ascii_lowercase());
    }
    None
}

fn read_event(lines: &[&str], resource: &str, etag: &str) -> Option<Event> {
    let property = |name| {
        lines
            .iter()
            .find(|line| property_name(line) == name)
            .and_then(|line| line.split_once(':'))
    };
    let text = |name| property(name).map_or_else(String::new, |(_, value)| unescape(value));
    let date = |name| {
        property(name).map(|(key, value)| {
            let tz = key
                .split(';')
                .find_map(|parameter| {
                    parameter
                        .split_once('=')
                        .filter(|(name, _)| name.eq_ignore_ascii_case("TZID"))
                        .map(|(_, zone)| {
                            zone.trim_matches('"').chars().take(120).collect::<String>()
                        })
                })
                .unwrap_or_default();
            (value.to_owned(), tz)
        })
    };
    if text("STATUS").eq_ignore_ascii_case("CANCELLED") {
        return None;
    }
    let (start, start_zone) = date("DTSTART")?;
    let (end, end_zone) = date("DTEND").unwrap_or_default();
    Some(Event {
        resource: resource.into(),
        etag: etag.into(),
        title: text("SUMMARY"),
        description: text("DESCRIPTION"),
        location: text("LOCATION"),
        color: property("COLOR").and_then(|(_, value)| calendar_color(value)),
        all_day: start.len() == 8,
        start,
        end,
        start_zone,
        end_zone,
        recurring: ["RRULE", "RDATE", "RECURRENCE-ID"]
            .iter()
            .any(|name| property(*name).is_some()),
    })
}

fn is_utc(value: &str) -> bool {
    value.len() == 16 && NaiveDateTime::parse_from_str(value, "%Y%m%dT%H%M%SZ").is_ok()
}
fn validate_event(input: &EventInput) -> Result<()> {
    let valid_date = |value: &str| {
        if input.all_day {
            value.len() == 8 && NaiveDate::parse_from_str(value, "%Y%m%d").is_ok()
        } else {
            is_utc(value)
        }
    };
    if input.title.trim().is_empty()
        || input.title.len() > 800
        || input.location.len() > 1600
        || input.description.len() > 16_000
        || input.repeat.as_deref().is_some_and(|value| {
            !matches!(value, "none" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY")
        })
        || !valid_date(&input.start)
        || !valid_date(&input.end)
        || input.start >= input.end
    {
        return Err("Enter a title and an end time after the start.".into());
    }
    Ok(())
}

fn escape_text(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace("\r\n", "\n")
        .replace(['\r', '\n'], "\\n")
        .replace(';', "\\;")
        .replace(',', "\\,")
}

fn write_event(source: &str, event: &EventInput) -> String {
    let mut depth = 0u32;
    let mut result = Vec::new();
    for line in unfold(source) {
        if line.eq_ignore_ascii_case("BEGIN:VEVENT") {
            depth = 1;
            result.push(line);
            let mode = if event.all_day { ";VALUE=DATE" } else { "" };
            result.extend([
                format!("DTSTAMP:{}", chrono::Utc::now().format("%Y%m%dT%H%M%SZ")),
                format!("DTSTART{mode}:{}", event.start),
                format!("DTEND{mode}:{}", event.end),
                format!("SUMMARY:{}", escape_text(&event.title)),
                format!("LOCATION:{}", escape_text(&event.location)),
                format!("DESCRIPTION:{}", escape_text(&event.description)),
            ]);
            if let Some(repeat) = event.repeat.as_deref().filter(|value| *value != "none") {
                result.push(format!("RRULE:FREQ={repeat}"));
            }
        } else {
            if depth == 1 && event.repeat.is_some() && property_name(&line) == "RRULE" {
                continue;
            }
            if depth == 1
                && matches!(
                    property_name(&line).as_str(),
                    "DTSTAMP"
                        | "DTSTART"
                        | "DTEND"
                        | "DURATION"
                        | "SUMMARY"
                        | "DESCRIPTION"
                        | "LOCATION"
                )
            {
                continue;
            }
            let upper = line.to_ascii_uppercase();
            if depth > 0 && upper.starts_with("BEGIN:") {
                depth += 1;
            }
            if depth > 0 && upper.starts_with("END:") {
                depth -= 1;
            }
            result.push(line);
        }
    }
    fold_calendar_lines(&result)
}

fn fold_calendar_lines(lines: &[String]) -> String {
    let mut text = String::new();
    for mut line in lines.iter().map(String::as_str) {
        let mut budget = 75;
        while line.len() > budget {
            let split = line.floor_char_boundary(budget);
            text.push_str(&line[..split]);
            text.push_str("\r\n ");
            line = &line[split..];
            budget = 74;
        }
        text.push_str(line);
        text.push_str("\r\n");
    }
    text
}

pub fn connect(
    db: &Connection,
    account: &Account,
    connection_id: Option<&str>,
    mut settings: Settings,
    secret: String,
) -> Result<Vec<Calendar>> {
    let storage_id = resolve_connection_id(db, &account.id, connection_id)?;
    settings.google = false;
    settings.server = settings.server.trim().to_owned();
    settings.username = settings.username.trim().to_owned();
    if settings.username.is_empty() {
        settings.username = account.email.clone();
    }
    if settings.server.len() > 2048
        || settings.username.len() > 500
        || secret.len() > 4096
        || settings
            .username
            .chars()
            .any(|ch| ch.is_control() || ch == ':')
    {
        return Err("Enter a valid calendar address, username, and password.".into());
    }
    let entry = local_key(&storage_id)?;
    let password = if settings.use_mail_password {
        crate::remote::unlock(&account.id)?
    } else if !secret.is_empty() {
        secret.clone()
    } else if self::settings(db, &storage_id)?.is_some_and(|old| {
        !old.google
            && !old.use_mail_password
            && old.server == settings.server
            && old.username == settings.username
    }) {
        entry
            .get_password()
            .map_err(|_| "Enter the calendar password.")?
    } else {
        return Err("Enter the calendar password.".into());
    };
    let calendars = DavClient::new(&settings, password)?.calendars()?;
    if !settings.use_mail_password && !secret.is_empty() {
        entry
            .set_password(&secret)
            .map_err(|_| "Couldn’t save the calendar password in the system keychain.")?;
    }
    db.execute("INSERT INTO calendar_connections VALUES (?1, ?2) ON CONFLICT(account) DO UPDATE SET json=excluded.json",
        params![storage_id, crate::store::encode(&settings)]).map_err(db_error)?;
    if settings.use_mail_password {
        let _ = entry.delete_credential();
    }
    Ok(calendars)
}

pub fn remove(db: &Connection, account: &str) -> Result<()> {
    if let Some(settings) = settings(db, account)? {
        if !settings.use_mail_password {
            match local_key(account)?.delete_credential() {
                Ok(()) | Err(credentials::Error::NoEntry) => {}
                Err(_) => {
                    return Err(
                        "Couldn’t remove the calendar password from the system keychain.".into(),
                    )
                }
            }
        }
        db.execute(
            "DELETE FROM calendar_connections WHERE account=?1",
            [account],
        )
        .map_err(db_error)?;
    }
    Ok(())
}

pub fn agenda_week_all(
    db: &Connection,
    account: &str,
    start: &str,
    end: &str,
) -> Result<Option<AgendaWeek>> {
    let conns = connections(db, account)?;
    if conns.is_empty() {
        return Ok(None);
    }
    let mut combined = AgendaWeek {
        schedule: TaskLists {
            tasks: Vec::new(),
            lists: Vec::new(),
            skipped: 0,
        },
        events: Vec::new(),
        skipped_events: 0,
    };
    let mut succeeded = 0usize;
    let mut first_error: Option<String> = None;
    for conn in &conns {
        match client(db, &conn.id).and_then(|dav| dav.agenda_week(start, end)) {
            Ok(week) => {
                succeeded += 1;
                combined.events.extend(week.events);
                combined.skipped_events += week.skipped_events;
                combined.schedule.tasks.extend(week.schedule.tasks);
                combined.schedule.lists.extend(week.schedule.lists);
                combined.schedule.skipped += week.schedule.skipped;
            }
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(error);
                }
                combined.skipped_events += 1;
            }
        }
    }
    if succeeded == 0 {
        return Err(first_error.unwrap_or_else(|| "Couldn’t load your calendar.".into()));
    }
    Ok(Some(combined))
}

pub fn change_task_for_account(
    db: &Connection,
    account: &str,
    calendar: &str,
    change: TaskChange,
) -> Result<()> {
    let conns = connections(db, account)?;
    if conns.is_empty() {
        return Err("Connect a CalDAV task list before editing tasks.".into());
    }
    let caldav_conns: Vec<_> = conns.iter().filter(|conn| !conn.settings.google).collect();
    if caldav_conns.is_empty() {
        return Err(
            "Google Calendar’s CalDAV connection does not expose Google Tasks.".into(),
        );
    }
    let target_origin = Url::parse(calendar).ok().map(|url| url.origin());
    let chosen = caldav_conns
        .iter()
        .find(|conn| {
            target_origin.is_some()
                && Url::parse(conn.settings.server.trim())
                    .ok()
                    .map(|url| url.origin())
                    == target_origin
        })
        .copied()
        .unwrap_or(caldav_conns[0]);
    client(db, &chosen.id)?.change_task(calendar, change)
}

pub fn client(db: &Connection, account: &str) -> Result<DavClient> {
    let settings = settings(db, account)?.ok_or("Connect a CalDAV calendar first.")?;
    let password = if settings.google {
        let saved = local_key(account)?
            .get_password()
            .map_err(|_| "Unlock the keychain to use your calendar.")?;
        let credentials: GoogleCredentials =
            serde_json::from_str(&saved).map_err(|_| "Reconnect your Google calendar.")?;
        google_token(&credentials, None)?.access_token
    } else if settings.use_mail_password {
        let mail_account = account.split("::cal::").next().unwrap_or(account);
        crate::remote::unlock(mail_account)?
    } else {
        local_key(account)?
            .get_password()
            .map_err(|_| "Unlock the keychain to use your calendar.")?
    };
    DavClient::new(&settings, password)
}

#[derive(Serialize, Deserialize)]
struct GoogleCredentials {
    client_id: String,
    client_secret: String,
    refresh_token: String,
}

#[derive(Deserialize)]
struct GoogleToken {
    access_token: String,
    #[serde(default)]
    refresh_token: String,
}

fn google_token(
    credentials: &GoogleCredentials,
    authorization: Option<(&str, &str, &str)>,
) -> Result<GoogleToken> {
    let http = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "Couldn’t initialize Google sign-in.")?;
    let request = http.post("https://oauth2.googleapis.com/token");
    let mut fields = vec![
        ("client_id", credentials.client_id.as_str()),
        ("client_secret", credentials.client_secret.as_str()),
    ];
    if let Some((code, redirect, verifier)) = authorization {
        fields.extend([
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect),
            ("code_verifier", verifier),
        ]);
    } else {
        fields.extend([
            ("grant_type", "refresh_token"),
            ("refresh_token", credentials.refresh_token.as_str()),
        ]);
    }
    let body: String = Url::parse_with_params("https://oauth2.googleapis.com/token", fields)
        .map_err(|_| "Invalid Google credentials.")?
        .query()
        .unwrap_or_default()
        .into();
    let response = request
        .header("content-type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .map_err(|_| "Couldn’t reach Google sign-in.")?;
    if !response.status().is_success() {
        return Err(
            "Google rejected the calendar sign-in. Check your Desktop OAuth client or reconnect."
                .into(),
        );
    }
    serde_json::from_str(&response_text(response)?)
        .map_err(|_| "Google didn’t return a calendar token.".into())
}

#[cfg(desktop)]
pub fn connect_google(
    db: &Connection,
    account: &Account,
    connection_id: Option<&str>,
    email: Option<&str>,
    client_id: String,
    client_secret: String,
) -> Result<Vec<Calendar>> {
    let storage_id = resolve_connection_id(db, &account.id, connection_id)?;
    let target_email = email
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(&account.email)
        .to_owned();
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use sha2::{Digest, Sha256};
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        time::Instant,
    };

    if !client_id.ends_with(".apps.googleusercontent.com")
        || client_id.len() > 250
        || client_secret.is_empty()
        || client_secret.len() > 512
        || client_id
            .chars()
            .chain(client_secret.chars())
            .any(char::is_control)
    {
        return Err("Enter the ID and secret of a Google OAuth Desktop app.".into());
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|_| "Couldn’t start the local Google sign-in callback.")?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "Couldn’t prepare Google sign-in.")?;
    let port = listener
        .local_addr()
        .map_err(|_| "Couldn’t find the Google callback port.")?
        .port();
    let redirect = format!("http://127.0.0.1:{port}/sumi-calendar");
    let state = uuid::Uuid::new_v4().simple().to_string();
    let verifier = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let login = Url::parse_with_params(
        "https://accounts.google.com/o/oauth2/v2/auth",
        [
            ("client_id", client_id.as_str()),
            ("redirect_uri", &redirect),
            ("response_type", "code"),
            ("scope", "https://www.googleapis.com/auth/calendar"),
            ("access_type", "offline"),
            ("prompt", "consent"),
            ("login_hint", &account.email),
            ("state", &state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ],
    )
    .map_err(|_| "Couldn’t prepare the Google sign-in link.")?;
    tauri_plugin_opener::open_url(login.as_str(), None::<&str>)
        .map_err(|_| "Couldn’t open Google sign-in in your browser.")?;
    let deadline = Instant::now() + Duration::from_secs(120);
    let code = loop {
        if Instant::now() >= deadline {
            return Err("Google sign-in timed out. Try again.".into());
        }
        let (mut stream, _) = match listener.accept() {
            Ok(connection) => connection,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(_) => return Err("The local sign-in callback failed.".into()),
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
        let mut line = String::new();
        if BufReader::new((&mut stream).take(8192))
            .read_line(&mut line)
            .is_err()
        {
            continue;
        }
        let target = line
            .strip_prefix("GET ")
            .and_then(|line| line.split_whitespace().next());
        let target = target.filter(|value| value.starts_with("/sumi-calendar?"));
        let params =
            target.and_then(|value| Url::parse(&format!("http://127.0.0.1:{port}{value}")).ok());
        let matching = params.as_ref().is_some_and(|url| {
            url.query_pairs()
                .any(|(key, value)| key == "state" && value == state)
        });
        if !matching {
            let _ = stream.write_all(
                b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
            continue;
        }
        let message = "You can return to Sumi.";
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nContent-Length: {}\r\n\r\n{}",
            message.len(),
            message
        );
        break params
            .and_then(|url| {
                url.query_pairs()
                    .find(|(key, _)| key == "code")
                    .map(|(_, code)| code.into_owned())
            })
            .ok_or("Google calendar sign-in was cancelled or denied.")?;
    };
    let mut credentials = GoogleCredentials {
        client_id,
        client_secret,
        refresh_token: String::new(),
    };
    let token = google_token(&credentials, Some((&code, &redirect, &verifier)))?;
    if token.refresh_token.is_empty() {
        return Err(
            "Google didn’t grant long-term calendar access. Reconnect and approve access.".into(),
        );
    }
    credentials.refresh_token = token.refresh_token;
    let encoded =
        percent_encoding::utf8_percent_encode(&target_email, percent_encoding::NON_ALPHANUMERIC);
    let settings = Settings {
        server: format!("https://apidata.googleusercontent.com/caldav/v2/{encoded}/user"),
        username: target_email,
        use_mail_password: false,
        google: true,
    };
    let calendars = DavClient::new(&settings, token.access_token)?.calendars()?;
    crate::store::get_account(db, &account.id)?;
    local_key(&storage_id)?
        .set_password(&crate::store::encode(&credentials))
        .map_err(|_| "Couldn’t store Google calendar credentials.")?;
    db.execute("INSERT INTO calendar_connections VALUES (?1, ?2) ON CONFLICT(account) DO UPDATE SET json=excluded.json",
        params![storage_id, crate::store::encode(&settings)]).map_err(db_error)?;
    Ok(calendars)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn readonly_expanded_instances_and_safe_event_roundtrip() {
        let raw = r"BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:fixed
RECURRENCE-ID:20261209T130000Z
DTSTART:20261209T130000Z
SUMMARY:Hello\, world
BEGIN:VALARM
DESCRIPTION:Alarm only
END:VALARM
END:VEVENT
END:VCALENDAR";
        let lines = unfold(raw);
        let events = vevents(&lines);
        let parsed = read_event(
            &events[0],
            "https://calendar.test/shared/fixed.ics",
            r#""version""#,
        )
        .unwrap();
        assert_eq!(parsed.title, "Hello, world");
        assert!(parsed.recurring);
        assert!(parsed.description.is_empty());
        let event = EventInput {
            resource: None,
            etag: None,
            title: "日本語".repeat(30),
            description: "Line 1
BEGIN:VEVENT"
                .into(),
            location: "Home; Desk".into(),
            start: "20261209".into(),
            end: "20261210".into(),
            all_day: true,
            series: false,
            repeat: None,
        };
        validate_event(&event).unwrap();
        let written = write_event(raw, &event);
        let lines = unfold(&written);
        let events = vevents(&lines);
        assert_eq!(events.len(), 1);
        let parsed = read_event(&events[0], "", "").unwrap();
        assert_eq!(parsed.title, event.title);
        assert_eq!(parsed.description, event.description);
        assert!(written.contains("DESCRIPTION:Alarm only"));
        assert!(written.contains("UID:fixed"));
    }

    #[test]
    fn credential_origin_and_calendar_resource_are_enforced() {
        let settings = Settings {
            server: "https://calendar.test/dav/".into(),
            username: "user".into(),
            use_mail_password: false,
            google: false,
        };
        let client = DavClient::new(&settings, String::new()).unwrap();
        assert!(client.href(&client.origin, "https://other.test/").is_err());
        assert!(client
            .href(&client.origin, "http://calendar.test/")
            .is_err());
        assert!(client
            .object_resource("/dav/calendar/", "/dav/calendar/event.ics")
            .is_ok());
        assert!(client
            .object_resource("/dav/calendar/", "/dav/other/event.ics")
            .is_err());
    }
}

#[cfg(test)]
mod task_tests {
    use super::*;

    #[test]
    fn agenda_calendar_colors_accept_event_names_and_calendar_hex() {
        let lines = unfold(
            "BEGIN:VEVENT\nUID:colored\nDTSTART:20261209T130000Z\nCOLOR:RebeccaPurple\nEND:VEVENT",
        );
        let event = read_event(&vevents(&lines)[0], "", "").unwrap();
        assert_eq!(event.color.as_deref(), Some("rebeccapurple"));
        assert_eq!(calendar_color("#30AB54FF").as_deref(), Some("#30ab54"));
        assert_eq!(calendar_color("#def").as_deref(), Some("#def"));
        assert!(calendar_color("url(https://example.test/)").is_none());
    }

    #[test]
    fn editing_preserves_timed_due_dates_and_completion_preserves_alarm_fields() {
        let source = "BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VTODO\nUID:one\nSUMMARY:Old\nDESCRIPTION:Keep this\nDUE;TZID=Europe/Prague:20261215T161500\nBEGIN:VALARM\nDESCRIPTION:Keep alarm\nTRIGGER:-PT15M\nEND:VALARM\nEND:VTODO\nEND:VCALENDAR\n";
        let edited =
            change_task_document(source, Some("Plan, then ship"), Some("2026-12-17"), None)
                .unwrap();
        assert!(edited.contains("SUMMARY:Plan\\, then ship\r\n"));
        assert!(edited.contains("DUE;TZID=Europe/Prague:20261217T161500\r\n"));
        let done = change_task_document(&edited, None, None, Some(true)).unwrap();
        assert!(done.contains("STATUS:COMPLETED\r\n"));
        assert!(done.contains("PERCENT-COMPLETE:100\r\n"));
        assert!(done.contains("COMPLETED:"));
        assert!(done.contains("DESCRIPTION:Keep this\r\n"));
        assert!(done.contains("DESCRIPTION:Keep alarm\r\n"));
        let reopened = change_task_document(&done, None, None, Some(false)).unwrap();
        assert!(reopened.contains("STATUS:NEEDS-ACTION\r\n"));
        assert!(!reopened.contains("\r\nCOMPLETED:"));
        assert!(reopened.contains("UID:one\r\n"));
    }

    #[test]
    fn recurring_tasks_and_unversioned_writes_are_rejected() {
        let source =
            "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:one\nRRULE:FREQ=DAILY\nEND:VTODO\nEND:VCALENDAR\n";
        assert!(change_task_document(source, None, None, Some(true)).is_err());
        assert!(!strong_task_etag("*"));
        assert!(!strong_task_etag(r#"W/"abc""#));
        assert!(!strong_task_etag(r#""abc", "def""#));
        assert!(strong_task_etag(r#""abc""#));
    }

    #[test]
    fn discovery_distinguishes_event_calendars_and_task_lists() {
        let client = DavClient::new(
            &Settings {
                server: "https://calendar.test/dav/".into(),
                username: "test".into(),
                use_mail_password: false,
                google: false,
            },
            String::new(),
        )
        .unwrap();
        let xml = r#"<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">
            <D:response><D:href>/dav/tasks/</D:href><D:propstat><D:prop>
            <D:displayname>Tasks</D:displayname><D:resourcetype><C:calendar/></D:resourcetype>
            <C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>
            </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
            <D:response><D:href>/dav/events/</D:href><D:propstat><D:prop>
            <D:displayname>Events</D:displayname><D:resourcetype><C:calendar/></D:resourcetype>
            <A:calendar-color>#08A662FF</A:calendar-color>
            <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
            </D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>
            </D:multistatus>"#;
        let lists = client
            .collections(&client.origin, &parse_xml(xml).unwrap())
            .unwrap();
        assert_eq!(lists.len(), 2);
        assert!(lists[0].tasks && !lists[0].events);
        assert!(lists[1].events && !lists[1].tasks);
        assert_eq!(lists[1].color.as_deref(), Some("#08a662"));
    }

    #[test]
    fn reads_open_and_completed_tasks_without_nested_alarm_properties() {
        let data = unfold("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:one\nSUMMARY:Call the\n  office\nDUE;VALUE=DATE:20261215\nBEGIN:VALARM\nDESCRIPTION:Alarm only\nEND:VALARM\nEND:VTODO\nBEGIN:VEVENT\nSUMMARY:Meeting\nEND:VEVENT\nBEGIN:VTODO\nUID:two\nSTATUS:COMPLETED\nEND:VTODO\nBEGIN:VTODO\nUID:three\nSTATUS:CANCELLED\nEND:VTODO\nEND:VCALENDAR");
        let tasks: Vec<_> = components(&data, "VTODO")
            .iter()
            .filter_map(|item| read_task(item, "Work"))
            .collect();
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].title, "Call the office");
        assert_eq!(tasks[0].due.as_deref(), Some("20261215"));
        assert!(!tasks[0].completed);
        assert!(tasks[1].completed);
    }
}
