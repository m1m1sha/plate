//! 测试用 stdin：固定长度小端浮点参数和 RGBA；stdout：元数据、灰度、有效性、色差。
use plate_core::{
    ImageCamera, RadialDistortion,
    rectify::{Grid, rectify},
};
use std::io::{self, Read, Write};
fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::BufWriter::new(io::stdout().lock());
    let mut raw = [0u8; 8];
    input.read_exact(&mut raw)?;
    let count = u64::from_le_bytes(raw);
    assert!(count <= 256);
    for _ in 0..count {
        let mut args = [0.; 26];
        for a in &mut args {
            input.read_exact(&mut raw)?;
            *a = f64::from_le_bytes(raw)
        }
        let (w, h) = (args[0] as usize, args[1] as usize);
        assert!(w <= 8192 && h <= 8192);
        let mut image = vec![0; w * h * 4];
        input.read_exact(&mut image)?;
        let grid = Grid {
            bounds: args[2..6].try_into().unwrap(),
            step: args[6],
            limit: args[7] as usize,
            matrix: std::array::from_fn(|i| args[8 + i * 3..11 + i * 3].try_into().unwrap()),
        };
        let cam = ImageCamera {
            width: w as u32,
            height: h as u32,
            fx: args[18],
            fy: args[19],
            cx: args[20],
            cy: args[21],
        };
        let d = RadialDistortion {
            k1: args[22],
            k2: args[23],
            p1: args[24],
            p2: args[25],
        };
        let r = rectify(&image, w, h, &grid, (args[17] != 0.).then_some((&cam, &d)))
            .expect("valid fixture");
        for v in [
            r.width as f64,
            r.height as f64,
            r.origin[0],
            r.origin[1],
            r.step,
        ] {
            output.write_all(&v.to_le_bytes())?
        }
        output.write_all(&r.gray)?;
        output.write_all(&r.valid)?;
        for v in r.tint {
            output.write_all(&v.to_le_bytes())?
        }
    }
    output.flush()
}
