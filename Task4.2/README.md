# Задание 4.2. Прототип Camunda-процесса

## Состав артефактов

- `process.bpmn` - исполняемый BPMN-процесс `payment-process` для Camunda 8.
- `docker-compose.yml` - стек Zeebe, Operate, Tasklist, Elasticsearch, деплой процесса и сервис-воркер.
- `deploy-process/Dockerfile` - образ для деплоя BPMN через `zbctl`.
- `payment-orchestrator/` - Node.js сервис с Zeebe workers для ключевых шагов Saga.
- `screenshots/` - скриншоты UI и логов после запуска.

## Что демонстрирует прототип

Сервис автоматически стартует набор сценариев из `.env`:

- `allow` - антифрод разрешает платеж, деньги переводятся контрагенту, клиент получает успешное уведомление;
- `deny` - антифрод отклоняет платеж, транзакция блокируется, клиенту выполняется возврат, служба безопасности получает уведомление;
- `manual-review` - антифрод отправляет платеж на ручную проверку, в Tasklist появляется user task `Manual fraud review`;
- `manual-review-allow` - такая же user task создается в Tasklist, затем сервис завершает ее через Tasklist API с решением `ALLOW`;
- `manual-review-deny` - такая же user task создается в Tasklist, затем сервис завершает ее через Tasklist API с решением `DENY`;
- `fraud-timeout` - worker эмулирует недоступный `FraudCheck Service` и не завершает job, после чего interrupting boundary timer переводит процесс в `ALLOW_BY_CUTOFF`.

## Запуск

```bash
docker compose up --build
```

После запуска:

- Operate: <http://localhost:8081>
- Tasklist: <http://localhost:8082>
- Payment Orchestrator healthcheck: <http://localhost:3000/health>

Если UI попросит логин и пароль, используйте `demo` / `demo`.

## Ручной запуск дополнительных сценариев

```bash
curl -X POST http://localhost:3000/payments/allow
curl -X POST http://localhost:3000/payments/deny
curl -X POST http://localhost:3000/payments/manual-review
curl -X POST http://localhost:3000/payments/manual-review-allow
curl -X POST http://localhost:3000/payments/manual-review-deny
curl -X POST http://localhost:3000/payments/fraud-timeout
curl -X POST http://localhost:3000/payments/transfer-fail
```

Для ручных сценариев `manual-review-allow` и `manual-review-deny` сервис логинится в Tasklist (`demo` / `demo`), находит user task по `processInstanceKey`, назначает ее на пользователя `demo` и завершает с переменной `manualReviewDecision`.

## Логи сервиса

```bash
docker compose logs payment-orchestrator
```

## Проверочные скриншоты

Скриншоты сняты в широком viewport `2240x1384`, чтобы таблицы Operate, диаграмма процесса и детали Tasklist были видны без обрезания по ширине.

- `screenshots/operate-dashboard.png` - дашборд Operate после запуска.
- `screenshots/operate-all-instances.png` - список инстансов: `allow`, `deny`, `manual-review`.
- `screenshots/operate-success-instance.png` - завершенный успешный платеж.
- `screenshots/operate-manual-instance.png` - процесс, остановленный на ручной проверке.
- `screenshots/tasklist-manual-review.png` - список задач Tasklist с `Manual fraud review`.
- `screenshots/tasklist-manual-review-details.png` - детали ручной задачи и переменные процесса.
- `screenshots/service-logs.png` - лог worker-сервиса с выполненными обработчиками.
