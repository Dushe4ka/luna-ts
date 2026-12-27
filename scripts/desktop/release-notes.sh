#!/usr/bin/env bash
# Render the download section from the same artifacts that gh release create uploads.
set -euo pipefail
repo=${GITHUB_REPOSITORY:?}
tag=${GITHUB_REF_NAME:?}
assets=${1:?Expected an artifact directory}
[[ $repo =~ ^[[:alnum:]_.-]+/[[:alnum:]_.-]+$ && $tag =~ ^desktop-v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || exit 1
version=${tag#desktop-v}

require_asset() {
  [[ -s "$assets/$1" ]] || { echo "Missing release asset: $1" >&2; exit 1; }
}

for file in Luna-"$version"-{arm64.dmg,x64.dmg,setup.exe,win.zip} install.sh install.ps1; do
  require_asset "$file"
done
for binary in luna-{darwin,linux}-{x64,arm64} luna-win32-x64.exe; do
  require_asset "$binary"
  require_asset "$binary.sha256"
done

sed -e "s|@repo@|https://github.com/$repo|g" -e "s|@tag@|$tag|g" -e "s|@version@|$version|g" <<'MARKDOWN'
## Скачать Luna Desktop @version@

| Ваш компьютер | Скачать |
| --- | --- |
| Mac с чипом Apple (серия M) | **[macOS · Apple Silicon (.dmg)](@repo@/releases/download/@tag@/Luna-@version@-arm64.dmg)** |
| Mac с процессором Intel | **[macOS · Intel (.dmg)](@repo@/releases/download/@tag@/Luna-@version@-x64.dmg)** |
| Windows x64 | **[Установщик (.exe)](@repo@/releases/download/@tag@/Luna-@version@-setup.exe)** |
| Windows x64 без установки | **[Переносная версия (.zip)](@repo@/releases/download/@tag@/Luna-@version@-win.zip)** |

Для переносной версии распакуйте весь архив и запустите `Luna.exe`. Сборки без сертификата разработчика. [Как открыть Luna в первый раз](@repo@/blob/@tag@/README.md#luna-desktop)

## Установить Luna в терминале

Если вы скачали Desktop, отдельно устанавливать CLI не нужно. Команды ниже установят **последнюю стабильную версию CLI**. Установщик определит архитектуру и проверит контрольную сумму.

**macOS или Linux** · x64 и ARM64, на Linux нужна glibc 2.17 или новее

```sh
installer=$(curl -fsSL --proto '=https' --proto-redir '=https' @repo@/releases/latest/download/install.sh) && sh -c "$installer"
```

**Windows x64** · PowerShell

```powershell
& ([scriptblock]::Create((New-Object Net.WebClient).DownloadString('@repo@/releases/latest/download/install.ps1')))
```

После установки запустите Luna по пути, который покажет установщик. [Установка без интернета и подключение Telegram](@repo@/blob/@tag@/docs/chat-channels.md)

---
MARKDOWN
