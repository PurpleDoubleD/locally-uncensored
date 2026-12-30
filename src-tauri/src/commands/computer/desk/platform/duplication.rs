//! The second way to the pixels of a display on Windows: Desktop Duplication.
//!
//! The first way copies the screen with GDI. This one asks the graphics card
//! for the finished image of one display. Windows has had it since version 8,
//! it needs no permission, draws no frame around the display and hands out
//! ordinary 8 bit colours on an HDR display too. It is only used when the
//! first way fails or comes back black: it is slower, and Windows allows
//! only a few programs to use it at once.

use super::super::capture::{from_bgra_rows, is_blank, upright, Turn};
use super::super::types::Rect;
use image::RgbaImage;
use std::time::{Duration, Instant};
use windows::core::{Interface, Result};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
    D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION, DXGI_MODE_ROTATION_ROTATE180, DXGI_MODE_ROTATION_ROTATE270, DXGI_MODE_ROTATION_ROTATE90,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput, IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO,
};

/// How long the graphics card gets to hand out an image with something on it.
/// The very first one can be empty.
const PATIENCE: Duration = Duration::from_millis(800);
const ONE_FRAME_MS: u32 = 100;

/// The pixels of the display that lies at `place` on the virtual desktop.
/// `None` when the graphics card does not hand them out. The image may still
/// be black; the caller looks.
pub fn capture(place: Rect) -> Option<RgbaImage> {
    unsafe {
        let (adapter, output, turn) = output_at(place).ok()??;
        duplicate(&adapter, &output, turn).ok().flatten()
    }
}

/// A computer with two graphics cards has its displays spread over both, and
/// a display can only be duplicated on the card it hangs on.
unsafe fn output_at(place: Rect) -> Result<Option<(IDXGIAdapter1, IDXGIOutput, Turn)>> {
    let factory: IDXGIFactory1 = CreateDXGIFactory1()?;
    let mut card = 0;
    while let Ok(adapter) = factory.EnumAdapters1(card) {
        card += 1;
        let mut index = 0;
        while let Ok(output) = adapter.EnumOutputs(index) {
            index += 1;
            let Ok(about) = output.GetDesc() else { continue };
            let at = about.DesktopCoordinates;
            if about.AttachedToDesktop.as_bool() && (at.left, at.top) == (place.x, place.y) {
                return Ok(Some((adapter, output, turn_of(about.Rotation))));
            }
        }
    }
    Ok(None)
}

fn turn_of(rotation: DXGI_MODE_ROTATION) -> Turn {
    match rotation {
        DXGI_MODE_ROTATION_ROTATE90 => Turn::Quarter,
        DXGI_MODE_ROTATION_ROTATE180 => Turn::Half,
        DXGI_MODE_ROTATION_ROTATE270 => Turn::ThreeQuarters,
        _ => Turn::None,
    }
}

unsafe fn duplicate(adapter: &IDXGIAdapter1, output: &IDXGIOutput, turn: Turn) -> Result<Option<RgbaImage>> {
    let mut device: Option<ID3D11Device> = None;
    let mut context: Option<ID3D11DeviceContext> = None;
    D3D11CreateDevice(
        adapter,
        D3D_DRIVER_TYPE_UNKNOWN,
        HMODULE::default(),
        D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        None,
        D3D11_SDK_VERSION,
        Some(&mut device),
        None,
        Some(&mut context),
    )?;
    let (Some(device), Some(context)) = (device, context) else { return Ok(None) };
    let duplication: IDXGIOutputDuplication = output.cast::<IDXGIOutput1>()?.DuplicateOutput(&device)?;

    let deadline = Instant::now() + PATIENCE;
    let mut last = None;
    while Instant::now() < deadline {
        let mut about = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        match duplication.AcquireNextFrame(ONE_FRAME_MS, &mut about, &mut resource) {
            Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => continue,
            Err(error) => return if last.is_some() { Ok(last) } else { Err(error) },
            Ok(()) => {}
        }
        let read = match &resource {
            Some(resource) => read_texture(&device, &context, &resource.cast::<ID3D11Texture2D>()?),
            None => Ok(None),
        };
        drop(resource);
        let _ = duplication.ReleaseFrame();
        if let Some(image) = read? {
            let seen = !is_blank(&image);
            last = Some(upright(image, turn));
            if seen {
                break;
            }
        }
    }
    Ok(last)
}

/// Copy the texture to where the processor can read it.
unsafe fn read_texture(device: &ID3D11Device, context: &ID3D11DeviceContext, source: &ID3D11Texture2D) -> Result<Option<RgbaImage>> {
    let mut about = D3D11_TEXTURE2D_DESC::default();
    source.GetDesc(&mut about);
    if about.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
        return Ok(None);
    }
    about.Usage = D3D11_USAGE_STAGING;
    about.BindFlags = 0;
    about.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    about.MiscFlags = 0;
    let mut copy: Option<ID3D11Texture2D> = None;
    device.CreateTexture2D(&about, None, Some(&mut copy))?;
    let Some(copy) = copy else { return Ok(None) };
    context.CopyResource(&copy, source);
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    context.Map(&copy, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
    let pitch = mapped.RowPitch as usize;
    let image = if mapped.pData.is_null() {
        None
    } else {
        let bytes = std::slice::from_raw_parts(mapped.pData as *const u8, pitch * about.Height as usize);
        from_bgra_rows(bytes, pitch, about.Width, about.Height)
    };
    context.Unmap(&copy, 0);
    Ok(image)
}
