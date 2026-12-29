/** @jsxImportSource react */
import {
  type AutomationNode,
  AutomationRecordOperation,
  AutomationTableName,
  AutomationTableQuery,
} from "@luna/protocol";
import type { AutomationsStore } from "@luna/react";
import { useRef, useState } from "react";
import { Icon } from "../../components/Icon.tsx";
import { TableManager } from "./TableManager.tsx";
import "./tables.css";

const actions = {
  get: "Найти по ключу",
  list: "Получить список",
  upsert: "Создать или обновить",
  delete: "Удалить по ключу",
};

/** Привязками key и value управляет общий InputBinding редактора. */
export function TableConfig({
  node,
  change,
  store,
}: {
  node: AutomationNode;
  change: (next: AutomationNode) => void;
  store?: AutomationsStore | undefined;
}) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const table = typeof node.config.table === "string" ? node.config.table : "";
  const name = AutomationTableName.safeParse(table);
  const operation = AutomationRecordOperation.safeParse(node.config.operation).data;
  const invalidLimit = !AutomationTableQuery.shape.limit.safeParse(node.config.limit).success;
  function update(key: string, value: string | number) {
    const config = { ...node.config, [key]: value };
    if (value === "") delete config[key];
    if (!config.operation) config.operation = "get";
    const inputs = { ...node.inputs };
    if (key === "operation") {
      if (value !== "upsert") delete inputs.value;
      if (value === "list") delete inputs.key;
      else {
        delete config.search;
        delete config.limit;
        delete config.after;
      }
    }
    change({ ...node, config, inputs });
  }
  return (
    <div className="luna-tables">
      {!open && (
        <>
          <label>
            Таблица
            <input
              value={table}
              maxLength={96}
              placeholder="Заказы"
              aria-invalid={!!table && !name.success}
              onChange={(e) => update("table", e.currentTarget.value)}
            />
          </label>
          {table && !name.success && (
            <small role="alert">Укажите название без управляющих символов.</small>
          )}
        </>
      )}
      {store && (
        <button
          type="button"
          className="lt-action"
          ref={toggle}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "back" : "edit"} size={16} />
          {open
            ? "К настройкам шага"
            : name.success
              ? "Открыть записи"
              : "Выбрать или создать таблицу"}
        </button>
      )}
      {store && open ? (
        <TableManager
          store={store}
          table={name.data}
          onSelect={(selected) => {
            update("table", selected);
            setOpen(false);
            toggle.current?.focus();
          }}
        />
      ) : (
        <>
          <label>
            Действие
            <select
              value={operation ?? ""}
              onChange={(e) => update("operation", e.currentTarget.value)}
            >
              {!operation && (
                <option disabled value="">
                  Выберите действие
                </option>
              )}
              {Object.entries(actions).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {operation === "list" ? (
            <>
              <label>
                Ключ содержит
                <input
                  maxLength={256}
                  placeholder="Все записи"
                  value={String(node.config.search ?? "")}
                  onChange={(e) => update("search", e.currentTarget.value)}
                />
              </label>
              <label>
                Записей на странице
                <input
                  type="number"
                  min={1}
                  max={100}
                  aria-invalid={invalidLimit}
                  placeholder="25"
                  value={String(node.config.limit ?? "")}
                  onChange={(e) =>
                    update("limit", e.currentTarget.value ? e.currentTarget.valueAsNumber : "")
                  }
                />
              </label>
              {invalidLimit && <small role="alert">Укажите целое число от 1 до 100.</small>}
              <label>
                После ключа
                <input
                  maxLength={256}
                  placeholder="С начала таблицы"
                  value={String(node.config.after ?? "")}
                  onChange={(e) => update("after", e.currentTarget.value)}
                />
              </label>
            </>
          ) : (
            <small>
              {operation === "upsert"
                ? "Задайте ключ и значение ниже. При первой записи Луна создаст таблицу. Если ключ уже есть, Луна заменит значение."
                : operation === "delete"
                  ? "Задайте ключ ниже. При запуске Луна удалит запись с этим ключом."
                  : "Задайте ключ ниже. Шаг вернёт значение и укажет, найдена ли запись."}
            </small>
          )}
        </>
      )}
    </div>
  );
}
