# Android-клиент «Досок»

Приложение открывает мобильный интерфейс board.endls.ru в Android WebView. Доски, карточки, комментарии, уведомления и настройки используют тот же интерфейс и API, что и в мобильном браузере. Вход через Endls открывается в системном браузере и возвращается в приложение. Android предоставляет выбор файла для загрузки, а скачанные вложения сохраняются в «Загрузки».

Для сборки нужны JDK 17 и Android SDK 35. Укажи каталог SDK в `ANDROID_HOME`.

```sh
cd android
./gradlew assembleDebug
```

Отладочный APK находится в `android/build/outputs/apk/debug/`. В Windows можно использовать `gradlew.bat assembleDebug`. Для установки поверх выпущенной версии и проверки ссылки возврата из Endls нужен APK с исходной подписью. Команда `build.ps1 -Release` собирает ту же Activity и принимает путь к штатному хранилищу ключей.

## Выпуск

Один раз добавь штатное хранилище ключей в Settings → Secrets and variables → Actions репозитория. Оно должно содержать ключ, которым подписан установленный APK.

| Секрет | Значение |
| --- | --- |
| `BOARD_KEYSTORE_BASE64` | Файл JKS или PKCS12 целиком в Base64 |
| `BOARD_KEYSTORE_PASSWORD` | Пароль хранилища |
| `BOARD_KEY_ALIAS` | Псевдоним ключа |
| `BOARD_KEY_PASSWORD` | Пароль ключа, если он отличается от пароля хранилища |

Файл можно передать в секрет из любой среды с Python и авторизованным `gh`. Команда передаёт Base64 через stdin.

```sh
python -c 'import base64, pathlib, sys; sys.stdout.buffer.write(base64.b64encode(pathlib.Path(sys.argv[1]).read_bytes()))' /path/to/board-release.jks | gh secret set BOARD_KEYSTORE_BASE64 --repo Caelzin/board
```

Запусти в GitHub вкладку Actions → Android release → Run workflow на основной ветке и включи `publish`. Можно заполнить `notes` списком изменений. Сборка проверит увеличение кода версии и совпадение сертификата с установленной версией. Подписанный APK появится в GitHub Releases. Запуск с выключенным `publish` проверяет сборку и версию без ключа и публикации.
