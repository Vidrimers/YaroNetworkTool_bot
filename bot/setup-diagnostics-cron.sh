#!/bin/bash

# Скрипт для настройки мониторинга VPN-сервисов (diagnostics-checker.js)
# Проверка запускается каждые 5 минут

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKER="$SCRIPT_DIR/diagnostics-checker.js"

echo "🔧 Настройка мониторинга VPN-сервисов..."
echo ""

# Проверяем, существует ли скрипт
if [ ! -f "$CHECKER" ]; then
    echo "❌ Ошибка: Файл diagnostics-checker.js не найден в $SCRIPT_DIR"
    exit 1
fi

# Делаем скрипт исполняемым
chmod +x "$CHECKER"
echo "✅ Скрипт diagnostics-checker.js сделан исполняемым"

# Проверяем, установлен ли node
if ! command -v node &> /dev/null; then
    echo "❌ Ошибка: Node.js не установлен"
    exit 1
fi

echo "✅ Node.js найден: $(node --version)"
echo ""

# Создаем cron задачу (каждые 5 минут)
CRON_JOB="*/5 * * * * cd $SCRIPT_DIR && /usr/bin/node $CHECKER >> /var/log/diagnostics-checker.log 2>&1"

# Проверяем, существует ли уже такая задача
if crontab -l 2>/dev/null | grep -q "diagnostics-checker.js"; then
    echo "⚠️  Cron задача для мониторинга уже существует"
    echo ""
    echo "Текущая задача:"
    crontab -l | grep "diagnostics-checker.js"
    echo ""
    # Удаляем старую задачу перед добавлением новой
    crontab -l | grep -v "diagnostics-checker.js" | crontab -
    echo "✅ Старая задача удалена"
fi

# Добавляем новую задачу
(crontab -l 2>/dev/null; echo "$CRON_JOB") | crontab -

echo "✅ Cron задача добавлена!"
echo ""
echo "📅 Расписание мониторинга:"
echo "   - каждые 5 минут"
echo ""
echo "📝 Логи сохраняются в: /var/log/diagnostics-checker.log"
echo "📝 Алерты: /home/xray-vpn/alerts.log"
echo ""
echo "⚙️  Управление:"
echo "   - Вкл/выкл: бот → Меню → 🛠 Админ-панель → 🩺 Диагностика"
echo "   - Просмотр алертов: бот → 🛠 Админ-панель → 📈 Мониторинг"
echo ""
echo "✅ Настройка завершена!"
