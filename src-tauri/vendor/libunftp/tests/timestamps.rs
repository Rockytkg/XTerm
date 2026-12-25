//! Protocol checks for modification times outside the calendar library's range.
mod common;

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
}

#[tokio::test(flavor = "current_thread")]
async fn mdtm_rejects_out_of_range_time_and_keeps_control_connection_usable() {
    let server = common::timestamps::server().await;
    let mut client = Client::connect(&server).await;
    assert_eq!(client.command("MDTM out-of-range").await, "550 Modification time is out of range\r\n");
    assert!(client.command("NOOP").await.starts_with("200 "));
    assert_eq!(client.command("MDTM epoch").await, "213 19700101000000\r\n");
    assert_eq!(client.command("MDTM before-epoch").await, "213 19691231235959\r\n");
}

#[tokio::test(flavor = "current_thread")]
async fn list_uses_unknown_date_placeholder_for_out_of_range_time() {
    let server = common::timestamps::server().await;
    let mut client = Client::connect(&server).await;
    let listing = client.listing("LIST").await;
    let line = listing.split("\r\n").find(|line| line.ends_with(" out-of-range")).unwrap();
    assert!(line.ends_with("--- -- --:-- out-of-range"), "{line}");
    assert!(listing.contains("Jan 01 1970 epoch\r\n"), "{listing}");
    assert!(listing.contains("Dec 31 1969 before-epoch\r\n"), "{listing}");
}

#[tokio::test(flavor = "current_thread")]
async fn machine_listings_omit_only_unrepresentable_modify_facts() {
    let server = common::timestamps::server().await;
    let mut client = Client::connect(&server).await;
    for (name, expected) in [
        ("out-of-range", None),
        ("epoch", Some("19700101000000")),
        ("before-epoch", Some("19691231235959")),
    ] {
        let listing = client.command(&format!("MLST {name}")).await;
        assert!(listing.starts_with("250-"), "{listing}");
        assert_modify_fact(&listing, expected);
    }
    let listing = client.listing("MLSD").await;
    for (name, expected) in [
        ("out-of-range", None),
        ("epoch", Some("19700101000000")),
        ("before-epoch", Some("19691231235959")),
    ] {
        let line = listing.split("\r\n").find(|line| line.ends_with(&format!(" {name}"))).unwrap();
        assert_modify_fact(line, expected);
    }
}

fn assert_modify_fact(listing: &str, expected: Option<&str>) {
    assert!(listing.contains("type=file;size=0;"), "{listing}");
    if let Some(time) = expected {
        assert!(listing.contains(&format!("modify={time};")), "{listing}");
    } else {
        assert!(!listing.contains("modify="), "{listing}");
    }
}
