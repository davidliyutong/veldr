use crate::{error::coded_error, splice::NativeSocketHandle};
use napi::Result;
use napi_derive::napi;
use net_splice::loopback::Loopback;
use std::io;

#[napi]
pub struct NativeLoopbackListener {
    listener: Loopback,
}

#[napi]
pub async fn listen_loopback(port: u32) -> Result<NativeLoopbackListener> {
    let port = u16::try_from(port).map_err(|_| coded_error("bad_request", "invalid port"))?;
    let bound = Loopback::bind(port).await.map_err(|error| {
        let code = if error.kind() == io::ErrorKind::AddrInUse {
            "port_in_use"
        } else {
            "listen"
        };
        coded_error(code, error)
    })?;
    Ok(NativeLoopbackListener { listener: bound })
}

#[napi]
impl NativeLoopbackListener {
    #[napi(getter)]
    pub fn port(&self) -> u32 {
        self.listener.port.into()
    }

    #[napi]
    pub fn close(&self) {
        self.listener.close();
    }

    #[napi]
    pub async fn accept(&self) -> Result<Option<NativeSocketHandle>> {
        self.listener
            .accept()
            .await
            .map(|socket| socket.map(|s| NativeSocketHandle::register(s.into_split())))
            .map_err(|e| coded_error("accept", e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn close_releases_the_port_before_an_outstanding_accept_resumes() {
        let listener = listen_loopback(0).await.unwrap();
        let port = listener.port() as u16;
        let pending = listener.accept();
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = &mut pending => panic!("unexpected connection"),
            _ = std::future::ready(()) => {}
        }
        listener.close();
        let _replacement = Loopback::bind(port).await.unwrap();
        assert!(pending.await.unwrap().is_none());
    }
}
