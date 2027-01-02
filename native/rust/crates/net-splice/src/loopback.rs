//! Bind both addresses before publishing a localhost port. A v4-only
//! reservation is safe only when this host cannot use IPv6 loopback.
use std::{
    future::poll_fn,
    io,
    net::{Ipv4Addr, Ipv6Addr},
    sync::Mutex,
    task::Poll,
};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

struct Sockets {
    v4: TcpListener,
    v6: Option<TcpListener>,
}

pub struct Loopback {
    sockets: Mutex<Option<Sockets>>,
    closed: CancellationToken,
    pub port: u16,
}

fn no_ipv6(error: &io::Error) -> bool {
    #[cfg(windows)]
    let unsupported = Some(10047); // WSAEAFNOSUPPORT
    #[cfg(unix)]
    let unsupported = Some(libc::EAFNOSUPPORT);
    error.kind() == io::ErrorKind::AddrNotAvailable || error.raw_os_error() == unsupported
}

impl Loopback {
    pub async fn bind(port: u16) -> io::Result<Self> {
        let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
        let port = v4.local_addr()?.port();
        let v6 = match TcpListener::bind((Ipv6Addr::LOCALHOST, port)).await {
            Ok(listener) => Some(listener),
            Err(error) if no_ipv6(&error) => None,
            Err(error) => return Err(error),
        };
        Ok(Self {
            sockets: Mutex::new(Some(Sockets { v4, v6 })),
            closed: CancellationToken::new(),
            port,
        })
    }

    /// Release both addresses before returning, even while accept is asleep.
    pub fn close(&self) {
        *self.sockets.lock().unwrap() = None;
        self.closed.cancel();
    }

    pub async fn closed(&self) {
        self.closed.cancelled().await;
    }

    pub async fn accept(&self) -> io::Result<Option<TcpStream>> {
        tokio::select! {
            biased;
            _ = self.closed() => Ok(None),
            result = self.accept_open() => result.map(Some),
        }
    }

    async fn accept_open(&self) -> io::Result<TcpStream> {
        loop {
            match self.next().await {
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::ConnectionAborted | io::ErrorKind::TimedOut
                    ) || matches!(e.raw_os_error(), Some(23 | 24 | 10024)) =>
                {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
                result => return result,
            }
        }
    }

    async fn next(&self) -> io::Result<TcpStream> {
        // Borrow the descriptors for a single nonblocking poll. The waiting
        // future owns no descriptor and close() wakes it through closed().
        let family = |ipv6| {
            poll_fn(move |cx| {
                let sockets = self.sockets.lock().unwrap();
                let listener =
                    sockets
                        .as_ref()
                        .and_then(|s| if ipv6 { s.v6.as_ref() } else { Some(&s.v4) });
                listener.map_or(Poll::Pending, |s| s.poll_accept(cx))
            })
        };
        let (socket, peer) = tokio::select! {
            r = family(false) => r,
            r = family(true) => r,
        }?;
        if !peer.ip().is_loopback() {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "non-loopback peer",
            ));
        }
        socket.set_nodelay(true)?;
        Ok(socket)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn closing_releases_the_port_while_accept_is_pending() {
        let pending = Loopback::bind(0).await.unwrap();
        let accept = pending.accept();
        tokio::pin!(accept);
        tokio::select! {biased; _=&mut accept=>panic!("unexpected connection"),_=tokio::task::yield_now()=>{}}
        pending.close();
        let _next = Loopback::bind(pending.port).await.unwrap();
        assert!(accept.await.unwrap().is_none());
    }

    #[tokio::test]
    async fn reserves_both_families_or_refuses_the_port() {
        let listener = Loopback::bind(0).await.unwrap();
        let port = listener.port;
        assert!(Loopback::bind(port).await.is_err());
        let _a = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap();
        assert!(listener
            .accept()
            .await
            .unwrap()
            .unwrap()
            .peer_addr()
            .unwrap()
            .is_ipv4());
        let has_v6 = listener
            .sockets
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .v6
            .is_some();
        if has_v6 {
            let _b = TcpStream::connect((Ipv6Addr::LOCALHOST, port))
                .await
                .unwrap();
            assert!(listener
                .accept()
                .await
                .unwrap()
                .unwrap()
                .peer_addr()
                .unwrap()
                .is_ipv6());
            drop(listener);
            let _only_v6 = TcpListener::bind((Ipv6Addr::LOCALHOST, port))
                .await
                .unwrap();
            assert!(Loopback::bind(port).await.is_err());
            let _free_v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
                .await
                .unwrap();
        }
    }
}
