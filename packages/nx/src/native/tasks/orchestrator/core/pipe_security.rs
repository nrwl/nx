//! Named pipes only this user and SYSTEM can open: Windows' default DACL lets
//! anyone read one.

use std::ffi::c_void;
use std::io;
use std::ptr::null_mut;
use std::sync::OnceLock;

use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use winapi::shared::minwindef::FALSE;
use winapi::shared::sddl::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use winapi::um::handleapi::CloseHandle;
use winapi::um::minwinbase::SECURITY_ATTRIBUTES;
use winapi::um::processthreadsapi::{GetCurrentProcess, OpenProcessToken};
use winapi::um::securitybaseapi::GetTokenInformation;
use winapi::um::winbase::LocalFree;
use winapi::um::winnt::{TOKEN_QUERY, TOKEN_USER, TokenUser};

/// `options.create(name)`, with a DACL for this user and SYSTEM alone
pub(super) fn create(options: &ServerOptions, name: &str) -> io::Result<NamedPipeServer> {
    static SDDL: OnceLock<Result<Vec<u16>, String>> = OnceLock::new();
    let sddl = SDDL.get_or_init(|| {
        user_sid().map_err(|e| e.to_string()).map(|sid| {
            format!("D:P(A;;GA;;;SY)(A;;GA;;;{sid})")
                .encode_utf16()
                .chain(Some(0))
                .collect()
        })
    });
    let sddl = sddl.as_ref().map_err(|e| io::Error::other(e.clone()))?;
    let mut descriptor = null_mut();
    // SAFETY: `sddl` is NUL-terminated; the descriptor is freed below
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1.into(),
            &mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: FALSE,
    };
    // SAFETY: `attributes` and its descriptor outlive the call
    let server = unsafe {
        options.create_with_security_attributes_raw(name, &mut attributes as *mut _ as *mut c_void)
    };
    unsafe { LocalFree(descriptor) };
    server
}

/// This process's user, as an SDDL SID string
fn user_sid() -> io::Result<String> {
    // SAFETY: each buffer is sized by the call that fills it, and each handle
    // or allocation is released before returning
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut len = 0;
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
        // u64s, as TOKEN_USER holds a pointer
        let mut buffer = vec![0u64; (len as usize).div_ceil(8)];
        let read = GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), len, &mut len);
        let error = io::Error::last_os_error();
        CloseHandle(token);
        if read == 0 {
            return Err(error);
        }
        let user = &*(buffer.as_ptr() as *const TOKEN_USER);
        let mut string = null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut string) == 0 {
            return Err(io::Error::last_os_error());
        }
        let len = (0..).take_while(|&i| *string.add(i) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(string, len));
        LocalFree(string.cast());
        Ok(sid)
    }
}
