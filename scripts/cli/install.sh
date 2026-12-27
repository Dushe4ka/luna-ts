#!/bin/sh
# Luna CLI. With a directory argument use *only* that local bundle.
set -eu
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "$#" -le 1 ] || fail "Использование: install.sh [каталог комплекта]"
case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux
    version=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
    case "$version" in
      "glibc "*) printf '%s\n' "$version" | awk -F'[ .]' '$2>2 || ($2==2 && $3>=17){ok=1} END{exit !ok}' ||
        fail "Для этой сборки нужен Linux с glibc 2.17 или новее." ;;
      *) fail "Не удалось подтвердить совместимость glibc. Для musl этот пакет не подходит." ;;
    esac ;;
  *) fail "Используйте установщик Luna для вашей ОС." ;;
esac
cpu=$(uname -m)
if [ "$os" = darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then cpu=arm64; fi
case "$cpu" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) fail "Нет готовой сборки Luna для $cpu." ;;
esac
name="luna-$os-$arch"
dest=${LUNA_BIN_DIR:-"$HOME/.local/bin"}
case "$dest" in /*) ;; *) fail "Нужен абсолютный путь LUNA_BIN_DIR." ;; esac
mkdir -p "$dest"
[ ! -d "$dest/luna" ] && [ ! -L "$dest/luna" ] || fail "Проверьте путь $dest/luna."
tmp=$(mktemp -d "$dest/.luna-install.XXXXXXXX")
trap 'rm -f "$tmp/$name" "$tmp/$name.sha256"; rmdir "$tmp"' EXIT
for file in "$name" "$name.sha256"; do
  if [ "$#" -eq 1 ]; then
    [ -f "$1/$file" ] && [ ! -L "$1/$file" ] || fail "Не найден файл $file для этого устройства."
    cat "$1/$file" >"$tmp/$file"
  else
    curl -fsSL --proto '=https' --proto-redir '=https' "https://github.com/Dushe4ka/luna-ts/releases/latest/download/$file" -o "$tmp/$file"
  fi
done
if command -v sha256sum >/dev/null 2>&1; then sum=$(sha256sum "$tmp/$name"); else sum=$(shasum -a 256 "$tmp/$name"); fi
expected=$(cat "$tmp/$name.sha256")
[ "${sum%% *}  $name" = "$expected" ] || fail "Контрольная сумма Luna не совпадает."
chmod 755 "$tmp/$name"
"$tmp/$name" --version </dev/null || fail "Не удалось запустить пакет на этой машине."
mv -f "$tmp/$name" "$dest/luna"
printf 'Готово. Запустите %s/luna\n' "$dest"
case ":${PATH:-}:" in *":$dest:"*) ;; *) printf 'Чтобы вызывать luna по имени, добавьте %s в PATH.\n' "$dest" ;; esac
