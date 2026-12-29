/** @jsxImportSource react */
import type { AutomationNode } from "@luna/protocol";
import { useId, useState } from "react";
// Чистый разбор без серверных зависимостей. Исполнитель в renderer не импортируем.
import {
  ScriptError,
  validateScript,
} from "../../../../../../luna/src/server/automation/script-parser.ts";

const starter = { javascript: "return input.value;", python: 'return input["value"]' };

export function ScriptFields({
  node,
  onChange,
}: {
  node: AutomationNode;
  onChange: (next: AutomationNode) => void;
}) {
  const id = useId();
  const [issue, setIssue] = useState<{
    nodeId: string;
    code: string;
    language: string;
    message: string;
  }>();
  const { config } = node;
  const language = config.language === "python" ? "python" : "javascript";
  const python = language === "python";
  const code = typeof config.code === "string" ? config.code : "";
  const error =
    issue?.nodeId === node.nodeId && issue.language === language && issue.code === code
      ? issue.message
      : undefined;
  const sample = python ? 'return float(input["value"]) * 2' : "return Number(input.value) * 2;";
  function check(next: AutomationNode) {
    try {
      validateScript(next);
      setIssue(undefined);
    } catch (reason) {
      setIssue({
        nodeId: next.nodeId,
        code: typeof next.config.code === "string" ? next.config.code : "",
        language: next.config.language === "python" ? "python" : "javascript",
        message: reason instanceof ScriptError ? reason.message : "Проверьте код шага.",
      });
    }
  }

  return (
    <>
      <label>
        Язык
        <select
          value={language}
          onChange={(event) => {
            const nextLanguage = event.currentTarget.value === "python" ? "python" : "javascript";
            const next = {
              ...node,
              config: {
                ...config,
                language: nextLanguage,
                code: code === starter[language] ? starter[nextLanguage] : code,
              },
            };
            onChange(next);
            if (code) check(next);
          }}
        >
          <option value="javascript">JavaScript</option>
          <option value="python">Python</option>
        </select>
      </label>
      <label>
        Код шага
        <textarea
          rows={5}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          placeholder={sample}
          value={code}
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error` : id}
          onInput={(event) => {
            setIssue(undefined);
            onChange({ ...node, config: { ...config, language, code: event.currentTarget.value } });
          }}
          onBlur={() => check(node)}
        />
      </label>
      {error && (
        <span role="alert" id={`${id}-error`}>
          {error}
        </span>
      )}
      <div id={id}>
        Входное значение доступно в <code>{python ? 'input["value"]' : "input.value"}</code>.
        Используйте <code>return</code> или оставьте выражение последней строкой.
      </div>
      <details>
        <summary>Что поддерживается</summary>
        <pre>{sample}</pre>
        <p>
          {python
            ? "Переменные вида x = 2, словари, списки, True, False и None. Доступны len, int, float, str, .strip(), .upper() и .lower()."
            : "Переменные const и let, объекты, массивы, true, false и null. Доступны Number, String, .length, .trim(), .toUpperCase() и .toLowerCase()."}
        </p>
        <p>
          По одной команде на строку. Поля по имени, индексы от нуля, скобки, +, -, *, /, сравнение
          чисел и {python ? "==, !=" : "===, !=="}. Знак + соединяет строки.
        </p>
        <p>До 8192 символов, 32 переменных и 512 операций. Без циклов, импорта, сети и файлов.</p>
      </details>
    </>
  );
}
