/** @jsxImportSource react */
import { DEFAULT_ORB } from "../../../../shared/orb.ts";
import { Icon } from "../../components/Icon.tsx";
import { ACCESS_LABELS } from "../../lib/access.ts";
import { Sphere } from "../../orb/Sphere.tsx";

export function Guide({ onClose }: { onClose: () => void }) {
  return (
    <section className="st-panel quick-guide" aria-labelledby="guide-title">
      <header>
        <Sphere prefs={{ ...DEFAULT_ORB, size: 52 }} status="idle" />
        <div>
          <h2 className="st-title" id="guide-title">
            Быстрый старт
          </h2>
          <p className="st-lead">Начните с обычного вопроса или дайте Luna задачу.</p>
        </div>
        <button
          type="button"
          className="btn btn--ghost"
          title="Закрыть памятку · Esc"
          aria-label="Закрыть памятку"
          onClick={onClose}
        >
          <Icon name="close" size={18} />
        </button>
      </header>
      <blockquote>
        Разбери заметки со встречи. Выдели решения и составь список дел со сроками.
      </blockquote>
      <dl>
        <div>
          <dt>Где начать</dt>
          <dd>
            В «Личном» можно общаться без проекта. Чтобы работать с папкой на компьютере, откройте
            её через «+» слева. Доверяйте только знакомым папкам.
          </dd>
        </div>
        <div>
          <dt>Как дать контекст</dt>
          <dd>
            Прикрепите заметки через «+» у поля ввода. В проекте наберите <kbd>@</kbd> для выбора
            файла или <kbd>/</kbd> для списка команд.
          </dd>
        </div>
        <div>
          <dt>Как проверить работу</dt>
          <dd>
            Выберите «{ACCESS_LABELS.ask}» над полем ввода. Читайте запросы на изменение файлов и
            запуск команд. В «О задаче» можно посмотреть ход работы агентов и изменения в Git.
          </dd>
        </div>
      </dl>
      <details>
        <summary>Мини-окно и дополнительные инструменты</summary>
        <p>
          Включите маленькую Luna в разделе «Внешний вид». Сверните основное окно и нажмите на
          сферу, чтобы задать вопрос. Правый клик откроет меню.
        </p>
        <p>
          Нажмите «Основной» над полем ввода, чтобы выбрать специалиста. В разделе «Профили агентов»
          можно создать свой профиль и выбрать для него инструкции, модель и инструменты.
        </p>
        <p>
          Чтобы передать часть задачи, введите @ в начале сообщения и выберите специалиста. В
          карточке поручения можно открыть его чат и уточнить задачу. Временную роль можно сохранить
          как профиль.
        </p>
        <p>
          В разделе «Плагины» можно подключить готовые инструкции и внешние программы. Для обычного
          чата это необязательно.
        </p>
      </details>
      <footer>
        <button type="button" className="btn btn--primary" onClick={onClose}>
          Перейти к работе
        </button>
        <span className="st-hint">Эта памятка всегда доступна в настройках.</span>
      </footer>
    </section>
  );
}
