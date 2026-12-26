//! Only compiled with --features rectify-lab. Copy the input once for several grids.
use plate_core::{
    ImageCamera, RadialDistortion,
    rectify::{Grid, Raster, rectify},
};
use wasm_bindgen::prelude::*;
#[wasm_bindgen]
pub struct RectifyLab {
    width: u32,
    height: u32,
    data: Vec<u8>,
    result: Option<Raster>,
}
#[wasm_bindgen]
impl RectifyLab {
    #[wasm_bindgen(constructor)]
    pub fn new(width: u32, height: u32, data: Vec<u8>) -> Result<RectifyLab, JsValue> {
        if width < 2
            || height < 2
            || width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(data.len() as u32)
        {
            return Err(JsValue::from_str("invalid RGBA"));
        }
        Ok(Self {
            width,
            height,
            data,
            result: None,
        })
    }
    pub fn sample(&mut self, args: &[f64]) -> Result<Vec<f64>, JsValue> {
        self.result = None;
        if args.len() != 26
            || args[0] != self.width as f64
            || args[1] != self.height as f64
            || args[7].fract() != 0.
            || !matches!(args[17], 0.0 | 1.0)
        {
            return Err(JsValue::from_str("invalid parameters"));
        }
        let grid = Grid {
            bounds: args[2..6].try_into().unwrap(),
            step: args[6],
            limit: args[7] as usize,
            matrix: std::array::from_fn(|i| args[8 + i * 3..11 + i * 3].try_into().unwrap()),
        };
        let cam = ImageCamera {
            width: self.width,
            height: self.height,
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

        let r = rectify(
            &self.data,
            self.width as usize,
            self.height as usize,
            &grid,
            (args[17] != 0.).then_some((&cam, &d)),
        )
        .map_err(JsValue::from_str)?;
        let meta = vec![
            r.width as f64,
            r.height as f64,
            r.origin[0],
            r.origin[1],
            r.step,
        ];
        self.result = Some(r);
        Ok(meta)
    }
    pub fn gray(&self) -> Vec<u8> {
        self.result
            .as_ref()
            .map(|r| r.gray.clone())
            .unwrap_or_default()
    }
    pub fn valid(&self) -> Vec<u8> {
        self.result
            .as_ref()
            .map(|r| r.valid.clone())
            .unwrap_or_default()
    }
    pub fn tint(&self) -> Vec<i16> {
        self.result
            .as_ref()
            .map(|r| r.tint.clone())
            .unwrap_or_default()
    }
}
