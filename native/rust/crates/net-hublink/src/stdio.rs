//! The private desktop channel can arrive as two pipes (native launcher)
//! or a pair of Unix sockets (a child launched by libuv). Both may be
//! nonblocking already. A blocking stdio read would turn EAGAIN into EOF.
use crate::{spawn_byte_stream_transport, ByteStreamOptions, L0Transport, TransportKind};
use std::{
    fs::File,
    io,
    os::{
        fd::AsFd,
        unix::{fs::FileTypeExt, net::UnixStream as Socket},
    },
};
use tokio::net::{
    unix::pipe::{Receiver, Sender},
    UnixStream,
};

fn socket(file: File) -> io::Result<UnixStream> {
    let socket = Socket::from(std::os::fd::OwnedFd::from(file));
    socket.set_nonblocking(true)?;
    UnixStream::from_std(socket)
}

pub fn transport() -> io::Result<L0Transport> {
    let read = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let write = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    let options = ByteStreamOptions::new(TransportKind::Stdio);
    if read.metadata()?.file_type().is_socket() && write.metadata()?.file_type().is_socket() {
        spawn_byte_stream_transport(socket(read)?, socket(write)?, options)
    } else {
        spawn_byte_stream_transport(
            Receiver::from_owned_fd(read.into())?,
            Sender::from_owned_fd(write.into())?,
            options,
        )
    }
    .map_err(io::Error::other)
}
