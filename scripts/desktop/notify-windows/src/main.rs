// Одно уведомление на запуск. Упакованная Luna не требует консоли или среды разработки.
#![windows_subsystem = "windows"]

use std::io::Read;
use std::path::Path;
#[cfg(windows)]
use std::process::ExitCode;

const INSTALLED: &str = "dev.luna.desktop";
const PORTABLE: &str = "dev.luna.desktop.portable";

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn read_body(input: impl Read) -> Result<String> {
    let mut text = String::new();
    input.take(1025).read_to_string(&mut text)?;
    if text.len() > 1024 || text.trim().is_empty() {
        return Err("invalid notice".into());
    }
    // Запрещённые в XML 1.0 символы заменяем до создания текстового узла.
    Ok(text.replace(|c: char| c < ' ' || c == '\u{fffe}' || c == '\u{ffff}', " "))
}

fn identity(resources: &Path) -> Result<&'static str> {
    let root = resources.parent().ok_or("missing app directory")?;
    if root.join("Uninstall Luna.exe").is_file() {
        Ok(INSTALLED)
    } else {
        Ok(PORTABLE)
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use windows::{
        core::HSTRING,
        Data::Xml::Dom::XmlDocument,
        Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
        UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager},
    };
    use windows_registry::CURRENT_USER;

    fn register_portable(icon: &Path) -> Result<()> {
        // Собственная временная запись ZIP. Путь уточняется при каждом запуске
        // (папку могли перенести). Настройки уведомлений Windows не трогаем.
        let icon = icon.to_str().ok_or("invalid icon path")?;
        let parent = CURRENT_USER.create(r"Software\Classes\AppUserModelId")?;
        let key = parent
            .options()
            .read()
            .write()
            .create()
            .volatile()
            .open(PORTABLE)?;
        for (name, value) in [("DisplayName", "Luna"), ("IconUri", icon)] {
            if key.get_string(name).as_deref().ok() != Some(value) {
                key.set_string(name, value)?;
                if key.get_string(name)? != value {
                    return Err("notification identity not saved".into());
                }
            }
        }
        Ok(())
    }

    fn deliver(body: &str) -> Result<()> {
        let exe = std::env::current_exe()?;
        let resources = exe.parent().ok_or("missing resources")?;
        let id = identity(resources)?;
        if id == PORTABLE {
            let icon = resources.join("icon.png");
            if !icon.is_file() {
                return Err("missing icon".into());
            }
            register_portable(&icon)?;
        }

        let xml = XmlDocument::new()?;
        xml.LoadXml(&HSTRING::from(r#"<toast><visual><binding template="ToastGeneric"><text>Luna</text><text/></binding></visual></toast>"#))?;
        let node = xml.GetElementsByTagName(&HSTRING::from("text"))?.Item(1)?;
        let text = HSTRING::from(body);
        node.SetInnerText(&text)?;
        if node.InnerText()? != text {
            return Err("invalid toast text".into());
        }
        let toast = ToastNotification::CreateToastNotification(&xml)?;
        let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(id))?;
        match std::env::args().nth(1).as_deref() {
            // Проверка поставки без показа баннера в CI.
            Some("--check-portable") if id == PORTABLE => (),
            Some("--check-installed") if id == INSTALLED => (),
            Some(_) => return Err("unexpected distribution".into()),
            None => {
                if notifier.Setting()? != NotificationSetting::Enabled {
                    return Err("notifications disabled".into());
                }
                notifier.Show(&toast)?;
            }
        }
        Ok(())
    }

    pub(super) fn run() -> Result<()> {
        let body = read_body(std::io::stdin().lock())?;
        // Все объекты WinRT освобождены к моменту выхода из deliver.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
        let result = deliver(&body);
        unsafe { RoUninitialize() };
        result
    }
}

#[cfg(windows)]
fn main() -> ExitCode {
    // Содержимое уведомления не выводим даже при ошибке.
    match native::run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unicode_is_text() {
        let sample = "Кофе ☕️ </text> & \"$x\" 日本語";
        assert_eq!(read_body(sample.as_bytes()).unwrap(), sample);
        assert_eq!(read_body(b"a\0b".as_slice()).unwrap(), "a b");
        assert!(read_body(b" ".as_slice()).is_err());
        assert!(read_body([255].as_slice()).is_err());
        assert!(read_body([b'x'; 1025].as_slice()).is_err());
    }

    #[test]
    fn portable_and_installed_are_separate() {
        let root = std::env::temp_dir().join(format!("Luna тест {}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let resources = root.join("resources");
        assert_eq!(identity(&resources).unwrap(), PORTABLE);
        let uninstaller = root.join("Uninstall Luna.exe");
        std::fs::write(&uninstaller, []).unwrap();
        assert_eq!(identity(&resources).unwrap(), INSTALLED);
        std::fs::remove_file(uninstaller).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
