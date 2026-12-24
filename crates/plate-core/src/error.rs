//! 统一结构化错误码（对应 docs/03-system-design.md 4.6，D01–D16）。
//! 任何降级/拒识必须返回可定位的错误码与重拍提示，禁止静默输出疑似合格数值。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Severity {
    /// 阻断：不得输出 mm 结论，必须重拍或转人工
    Blocking,
    /// 降级：可转半自动/手动，但仍须通过 2 mm 校验
    Degrade,
    /// 提示：精度未受损，仅标记超限/人工复核
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiError {
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
    pub retry_hint: String,
    pub details: String,
}

impl ApiError {
    pub fn new(
        code: &'static str,
        severity: Severity,
        message: impl Into<String>,
        retry_hint: impl Into<String>,
        details: impl Into<String>,
    ) -> Self {
        Self {
            code,
            severity,
            message: message.into(),
            retry_hint: retry_hint.into(),
            details: details.into(),
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "[{}] {} | 建议：{} | {}",
            self.code, self.message, self.retry_hint, self.details
        )
    }
}

impl std::error::Error for ApiError {}

pub mod codes {
    pub const D01_MARKER_MISSING: &str = "E001";
    pub const D02_SPEC_CONFLICT: &str = "E006";
    pub const D03_COPLANAR: &str = "E002";
    pub const D04_CONFIDENCE: &str = "E004_CONF";
    pub const D05_BLUR: &str = "E003_BLUR";
    pub const D06_EXPOSURE: &str = "E003_EXP";
    pub const D07_LOW_CONTRAST: &str = "E003_CONTRAST";
    pub const D08_PERSPECTIVE: &str = "E004_ANGLE";
    pub const D09_EXTRAPOLATION: &str = "E004_EXTRAP";
    pub const D10_MOSAIC_CONFLICT: &str = "E005";
    pub const D11_NETWORK: &str = "E011";
    pub const D12_BACKEND_TIMEOUT: &str = "E012";
    pub const D13_DEVICE: &str = "E013";
    pub const D14_MEMORY: &str = "E014";
    pub const D15_INCONSISTENT: &str = "E015";
    pub const D16_CURVE_BUDGET: &str = "E016";
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn error_carries_actionable_retry_hint() {
        let e = ApiError::new(
            codes::D01_MARKER_MISSING,
            Severity::Blocking,
            "未检出定位标识",
            "请将 A4/A3 标识完整入镜，或选择规格并输入真值",
            "markers=0",
        );
        assert_eq!(e.severity, Severity::Blocking);
        assert!(e.retry_hint.contains("A4/A3"));
    }
}
