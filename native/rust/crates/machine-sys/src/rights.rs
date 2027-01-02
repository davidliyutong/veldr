// SCM_RIGHTS retains the checked open file description even if the path
// changes while the transfer runs. No pathname is reopened by the receiver.
use rustix::net::{
    recvmsg, sendmsg, RecvAncillaryBuffer, RecvAncillaryMessage, RecvFlags, SendAncillaryBuffer,
    SendAncillaryMessage, SendFlags,
};
use std::{
    io::{self, IoSlice, IoSliceMut},
    mem::MaybeUninit,
    os::fd::{AsFd, OwnedFd},
};

pub fn send(socket: impl AsFd, file: impl AsFd) -> io::Result<()> {
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut control = SendAncillaryBuffer::new(&mut space);
    let files = [file.as_fd()];
    if !control.push(SendAncillaryMessage::ScmRights(&files)) {
        return Err(io::Error::other("cannot attach descriptor"));
    }
    let bytes = sendmsg(
        socket,
        &[IoSlice::new(&[0])],
        &mut control,
        SendFlags::empty(),
    )?;
    if bytes != 1 {
        return Err(io::ErrorKind::WriteZero.into());
    }
    Ok(())
}

/// A refusal is an ordinary JSON line. Retain its first byte.
pub fn receive(socket: impl AsFd) -> io::Result<Result<OwnedFd, u8>> {
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(1))];
    let mut control = RecvAncillaryBuffer::new(&mut space);
    let mut byte = [0u8];
    #[cfg(target_os = "linux")]
    let flags = RecvFlags::CMSG_CLOEXEC;
    #[cfg(not(target_os = "linux"))]
    let flags = RecvFlags::empty();
    let msg = recvmsg(
        socket,
        &mut [IoSliceMut::new(&mut byte)],
        &mut control,
        flags,
    )?;
    if msg.bytes != 1 {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    let mut file = None;
    for message in control.drain() {
        if let RecvAncillaryMessage::ScmRights(fds) = message {
            for fd in fds {
                if file.replace(fd).is_some() {
                    return Err(io::ErrorKind::InvalidData.into());
                }
            }
        }
    }
    match (byte[0], file) {
        (0, Some(fd)) => {
            #[cfg(not(target_os = "linux"))]
            rustix::io::fcntl_setfd(&fd, rustix::io::FdFlags::CLOEXEC)?;
            Ok(Ok(fd))
        }
        (b'{', None) => Ok(Err(b'{')),
        _ => Err(io::ErrorKind::InvalidData.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;

    #[test]
    fn opened_endpoint_survives_sender_close() {
        let (a, b) = UnixStream::pair().unwrap();
        let (left, mut right) = UnixStream::pair().unwrap();
        send(&a, &left).unwrap();
        drop(left);
        let mut received = UnixStream::from(receive(&b).unwrap().unwrap());
        right.write_all(b"body").unwrap();
        let mut bytes = [0; 4];
        received.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"body");
    }
}
