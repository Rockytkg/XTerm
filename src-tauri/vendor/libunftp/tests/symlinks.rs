//! MLST and MLSD describe a symlink by what it points to, while LIST still shows the link.
#![cfg(unix)]
mod common;

use std::os::unix::fs::symlink;
use std::path::Path;
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    time::timeout,
};

struct Client(BufReader<TcpStream>);

impl Client {
    async fn connect(server: &common::TestServer) -> Self {
        let mut client = Self(BufReader::new(server.connect().await));
        assert!(client.reply().await.starts_with("220 "));
        assert!(client.command("USER anonymous").await.starts_with("331 "));
        assert!(client.command("PASS test").await.starts_with("230 "));
        client
    }

    async fn reply(&mut self) -> String {
        timeout(Duration::from_secs(5), async {
            let mut reply = String::new();
            assert_ne!(self.0.read_line(&mut reply).await.unwrap(), 0);
            if reply.as_bytes().get(3) == Some(&b'-') {
                let end = format!("{} ", &reply[..3]);
                loop {
                    let mut line = String::new();
                    assert_ne!(self.0.read_line(&mut line).await.unwrap(), 0);
                    let done = line.starts_with(&end);
                    reply.push_str(&line);
                    if done {
                        break;
                    }
                }
            }
            reply
        })
        .await
        .expect("server must reply without leaving the client waiting")
    }

    async fn command(&mut self, command: &str) -> String {
        self.0.get_mut().write_all(format!("{command}\r\n").as_bytes()).await.unwrap();
        self.reply().await
    }

    async fn listing(&mut self, command: &str) -> String {
        let epsv = self.command("EPSV").await;
        assert!(epsv.starts_with("229 "), "{epsv}");
        let port = epsv.split('|').nth(3).unwrap().parse::<u16>().unwrap();
        let mut data = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        assert!(self.command(command).await.starts_with("150 "));
        let mut listing = String::new();
        timeout(Duration::from_secs(5), data.read_to_string(&mut listing)).await.unwrap().unwrap();
        assert!(self.reply().await.starts_with("226 "));
        listing
    }

    /// The facts MLST reports for `name`, or `None` when it answers with an error.
    async fn mlst_facts(&mut self, name: &str) -> Option<String> {
        let reply = self.command(&format!("MLST {name}")).await;
        let entry = reply.strip_prefix("250-")?.lines().nth(1)?;
        Some(entry.trim_start().split_once(' ')?.0.to_string())
    }
}

/// The facts on the MLSD line for `name`, if the listing has one.
fn mlsd_facts(listing: &str, name: &str) -> Option<String> {
    let line = listing.lines().find(|line| line.split_once(' ').is_some_and(|(_, entry)| entry == name))?;
    Some(line.split_once(' ')?.0.to_string())
}

#[tokio::test(flavor = "current_thread")]
async fn machine_listings_agree_on_symlink_targets() {
    let server = common::TestServer::start_with(|builder| builder).await;
    let root = &server.root.0;
    std::fs::write(root.join("hello.txt"), "hello world").unwrap();
    std::fs::create_dir(root.join("subdir")).unwrap();
    symlink("hello.txt", root.join("link_to_file")).unwrap();
    symlink("subdir", root.join("link_to_dir")).unwrap();
    symlink("missing", root.join("dangling")).unwrap();
    symlink(root.join("hello.txt"), root.join("escaping")).unwrap();
    let mut client = Client::connect(&server).await;

    let listing = client.listing("MLSD").await;
    for (name, expected) in [("link_to_file", "type=file;size=11;"), ("link_to_dir", "type=dir;")] {
        let facts = client.mlst_facts(name).await.unwrap_or_else(|| panic!("MLST {name} failed"));
        assert!(facts.starts_with(expected), "{name}: {facts}");
        assert_eq!(mlsd_facts(&listing, name), Some(facts), "{name}");
    }
    for name in ["dangling", "escaping"] {
        assert_eq!(client.mlst_facts(name).await, None, "{name}");
        assert_eq!(mlsd_facts(&listing, name), None, "{name}: {listing}");
    }
    assert!(mlsd_facts(&listing, "hello.txt").is_some(), "{listing}");

    let listing = client.listing("LIST").await;
    assert!(listing.contains(" link_to_file -> hello.txt\r\n"), "{listing}");
    assert!(listing.contains(" dangling -> missing\r\n"), "{listing}");
}

/// RNFR and RNTO rename a link as a directory entry, whatever its target, and its target stays as
/// it was. Neither name may lead outside the root, including through a link to a parent directory.
#[tokio::test(flavor = "current_thread")]
async fn rnfr_rnto_rename_symlink_entries() {
    let (parent, server) = common::symlink_rename_server().await;
    let root = &server.root.0;
    let outside = parent.0.join("outside.txt");
    std::fs::write(root.join("hello.txt"), "hello world").unwrap();
    std::fs::create_dir(root.join("subdir")).unwrap();
    symlink("hello.txt", root.join("link_to_file")).unwrap();
    symlink("subdir", root.join("link_to_dir")).unwrap();
    symlink("missing", root.join("dangling")).unwrap();
    symlink(&outside, root.join("escaping")).unwrap();
    let mut client = Client::connect(&server).await;

    for (link, target) in [
        ("link_to_file", Path::new("hello.txt")),
        ("link_to_dir", Path::new("subdir")),
        ("dangling", Path::new("missing")),
        ("escaping", outside.as_path()),
    ] {
        let reply = client.command(&format!("RNFR {link}")).await;
        assert!(reply.starts_with("350 "), "{link}: {reply}");
        let reply = client.command(&format!("RNTO renamed_{link}")).await;
        assert!(reply.starts_with("250 "), "{link}: {reply}");
        assert_eq!(std::fs::read_link(root.join(format!("renamed_{link}"))).unwrap(), target, "{link}");
    }
    assert_eq!(std::fs::read_to_string(root.join("hello.txt")).unwrap(), "hello world");
    assert!(root.join("subdir").is_dir());

    for name in ["up/outside.txt", "../outside.txt"] {
        let reply = client.command(&format!("RNFR {name}")).await;
        assert!(reply.starts_with("550 "), "{name}: {reply}");
    }
    for name in ["up/moved", "../moved"] {
        assert!(client.command("RNFR renamed_link_to_file").await.starts_with("350 "));
        let reply = client.command(&format!("RNTO {name}")).await;
        assert!(reply.starts_with("550 "), "{name}: {reply}");
    }
    assert!(std::fs::symlink_metadata(root.join("renamed_link_to_file")).unwrap().is_symlink());
    assert_eq!(std::fs::read_to_string(outside).unwrap(), "outside");
    assert!(!parent.0.join("moved").exists());
}

/// A link whose name is not UTF-8 is looked up by that name, not by the UTF-8 form the
/// listing shows, which here belongs to a directory next to it.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "current_thread")]
async fn mlsd_resolves_a_symlink_with_a_non_utf8_name() {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

    let server = common::TestServer::start_with(|builder| builder).await;
    let root = &server.root.0;
    std::fs::write(root.join("hello.txt"), "hello world").unwrap();
    symlink("hello.txt", root.join(OsStr::from_bytes(b"link_\xff"))).unwrap();
    std::fs::create_dir(root.join("link_\u{FFFD}")).unwrap();
    let mut client = Client::connect(&server).await;

    let listing = client.listing("MLSD").await;
    let mut facts: Vec<&str> = listing
        .lines()
        .filter_map(|line| line.split_once(' '))
        .filter(|(_, name)| *name == "link_\u{FFFD}")
        .map(|(facts, _)| facts)
        .collect();
    facts.sort_unstable();
    assert_eq!(facts.len(), 2, "{listing}");
    assert!(facts[0].starts_with("type=dir;"), "{listing}");
    assert!(facts[1].starts_with("type=file;size=11;"), "{listing}");
}
