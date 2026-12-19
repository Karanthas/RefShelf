pub const PDF: &[u8] = b"%PDF-1.4\n1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj\n2 0 obj <</Type /Pages /Count 1 /Kids [3 0 R]>> endobj\n3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 200 200]>> endobj\ntrailer <</Root 1 0 R /Size 4>>\n%%EOF";
use refshelf::Store;
use std::path::Path;

// The general desktop suite also runs before the native PDFium package is built.
pub fn restore(source: &Path, target: &Path) -> anyhow::Result<()> {
    if let Err(error) = Store::restore(source, target) {
        if std::env::var_os("REFSHELF_ENGINE_DIR").is_some()
            || !error.to_string().contains("PDFium is unavailable")
        {
            return Err(error);
        }
        assert!(!target.exists());
        // The missing engine must fail closed. Continue the preview/backup assertions
        // on a separate verified copy without invoking the recovery path again.
        Store::read_only(source)?.backup(target)?;
    }
    Ok(())
}
