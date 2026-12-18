use super::*;
use std::sync::Mutex;

struct Pages(Mutex<std::collections::VecDeque<Value>>);
impl Pages {
    fn new(pages: Vec<Value>) -> Self {
        Self(Mutex::new(pages.into()))
    }
}

impl PlaylistTransport for Pages {
    async fn json(
        &self,
        url: &Url,
        fields: Option<String>,
        referer: Option<&Url>,
    ) -> ImportResult<Value> {
        let page = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(ImportError::network)?;
        if let Some(expected) = page["url"].as_str() {
            assert_eq!(url.as_str(), expected);
        }
        if let Some(expected) = page["body"].as_str() {
            assert!(fields.unwrap().contains(expected));
        }
        assert_eq!(
            referer.is_some(),
            url.host_str().unwrap().ends_with("vk.ru")
        );
        Ok(page)
    }
}

#[tokio::test]
async fn yandex_pages_and_hydration_preserve_order_and_versions() {
    let Link::Yandex(link) =
        parse("https://music.yandex.ru/playlists/lk.94ed18e6-c1a7-4ece-9879-650d490f3515?ref=ios")
            .unwrap()
    else {
        panic!()
    };
    let pages = Pages::new(vec![
        json!({"url":"https://api.music.yandex.net/playlist/lk.94ed18e6-c1a7-4ece-9879-650d490f3515?page=0&page-size=1000",
        "result":{"title":"Песни","trackCount":3,"tracks":[{"id":2},{"id":1}]}}),
        json!({"result":{"tracks":[{"id":3,"track":{"id":3,"title":"Third"}}]}}),
        json!({"url":"https://api.music.yandex.net/tracks","body":"track-ids=2%2C1",
            "result":[{"id":1,"title":"Second"},{"id":2,"title":"First","version":"Live","durationMs":184999,"artists":[{"name":"A"},{"name":"B"}]}]}),
    ]);
    let list = yandex::read(&link, &pages).await.unwrap();
    assert_eq!(list.title, "Песни");
    assert!(!list.url.contains('?'));
    assert_eq!(
        list.tracks
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        ["2", "1", "3"]
    );
    assert_eq!(list.tracks[0].artist, "A, B");
    assert_eq!(list.tracks[0].title, "First — Live");
    assert_eq!(list.tracks[0].duration, 185.0);
}

#[tokio::test]
async fn yandex_refuses_partial_repeated_and_private_lists() {
    let Link::Yandex(link) = parse("https://music.yandex.ru/users/test/playlists/1").unwrap()
    else {
        panic!()
    };
    let page = json!({"result":{"trackCount":2,"tracks":[{"id":1}]}});
    for (pages, code) in [
        (vec![page.clone(), page.clone()], "incomplete"),
        (vec![page, json!({"result":{}})], "incomplete"),
        (vec![json!({"result":{"visibility":"private"}})], "access"),
        (vec![json!({"result":{"trackCount":10001}})], "incomplete"),
        (vec![], "network"),
    ] {
        assert_eq!(
            yandex::read(&link, &Pages::new(pages))
                .await
                .err()
                .unwrap()
                .code,
            code
        );
    }
}

#[tokio::test]
async fn vk_pages_preserve_artwork_and_reject_damaged_or_repeated_rows() {
    let Link::Vk(link) = parse("https://vk.ru/audio_playlist305328431_14").unwrap() else {
        panic!()
    };
    let first = json!({"body":"offset=0","data":[{"playlist":{"id":14,"ownerId":305328431,"title":"My &amp; songs","totalCount":2,"hasMore":true,"thumb":{"photo_68":"small","photo_600":"large"}},"list":[[1,2,"","Song","Artist",180]]}]});
    let last = json!({"body":"offset=1","payload":[0,[{"playlist":{"list":[[2,2,"","Two","Artist",180]],"hasMore":false}}]]});
    let list = vk::read(&link, &Pages::new(vec![first.clone(), last]), true)
        .await
        .unwrap();
    assert_eq!(list.title, "My & songs");
    assert_eq!(list.tracks.len(), 2);
    assert_eq!(list.cover.as_deref(), Some("large"));
    let mut repeated = first.clone();
    repeated["body"] = json!("offset=1");
    for (pages, code) in [
        (vec![first, repeated], "incomplete"),
        (
            vec![json!({"data":[{"list":[[1,2,"","�����","Artist",119]]}]})],
            "incomplete",
        ),
        (vec![json!({"data":[{"list":[[1]]}]})], "incomplete"),
        (
            vec![json!({"data":[{"list":[],"totalCount":1,"hasMore":false}]})],
            "incomplete",
        ),
        (vec![json!({})], "access"),
        (vec![], "network"),
    ] {
        assert_eq!(
            vk::read(&link, &Pages::new(pages), false)
                .await
                .err()
                .unwrap()
                .code,
            code
        );
    }
}

#[test]
fn desktop_import_checks_origins_and_decodes_text() {
    for url in [
        "file:///test",
        "https://vk.ru.evil.com/audio_playlist1_2",
        "https://u:p@vk.ru/audio_playlist1_2",
        "https://vk.ru:8000/audio_playlist1_2",
        "https://music.yandex.ru/users/%2e%2e%2fadmin/playlists/1",
    ] {
        assert!(parse(url).is_err());
    }
    assert!(vk::navigation(
        &Url::parse("https://id.vk.com/login").unwrap()
    ));
    assert!(vk::playlist_page(
        &Url::parse("https://vk.ru/music/playlist/1_2").unwrap()
    ));
    for url in [
        "https://vk.id.invalid/",
        "http://vk.ru/",
        "https://u:p@vk.ru/",
        "https://vk.ru:9000/",
    ] {
        assert!(!vk::navigation(&Url::parse(url).unwrap()));
    }
    assert_eq!(text(&json!("&lt;b&gt;madk1d&lt;/b&gt;\u{200b}")), "madk1d");
    let title = "тёмный принц 🎵";
    assert_eq!(
        decode("application/json; charset=utf-8", title.as_bytes(), true).unwrap(),
        title
    );
}
