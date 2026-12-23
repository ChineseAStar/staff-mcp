import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Terminal } from '@xterm/xterm';

const keys = ['Esc', 'Tab', '←', '↑', '↓', '→'];
const controls = ['C', 'D', 'Z', 'L', 'A', 'E'];
const arrows: Record<string, string> = {
    '←': 'D',
    '↑': 'A',
    '↓': 'B',
    '→': 'C',
};

export function MobileInput({
    disabled,
    terminal,
    send,
}: {
    disabled: boolean;
    terminal: React.RefObject<Terminal | undefined>;
    send: (data: string) => boolean;
}) {
    // Let the native editor own its value, selection and IME composition. Never
    // feed provisional text into the PTY or synthesize local terminal echo.
    const editor = useRef<HTMLInputElement>(null);
    const composing = useRef(false);
    const [direct, setDirect] = useState(false);
    const [ctrl, setCtrl] = useState(false);
    const [warning, setWarning] = useState('');

    function toggleMode() {
        const term = terminal.current;
        if (!term?.textarea || composing.current) return;
        setCtrl(false);
        setWarning('');
        // Keep focus inside the tap gesture (required to summon the iOS keyboard).
        const nextDirect = !direct;
        flushSync(() => setDirect(nextDirect));
        term.textarea.inert = !nextDirect;
        // xterm 6 skips input-only insertText events in screen reader mode.
        term.options.screenReaderMode = !nextDirect;
        if (nextDirect) term.focus();
        else editor.current?.focus();
    }

    function submit(suffix: string) {
        const field = editor.current;
        if (!field || composing.current || disabled) return;
        // Tab completes the pending prefix on the remote shell, without Enter.
        if (send(field.value + suffix)) {
            field.value = '';
            setCtrl(false);
            setWarning('');
        }
        field.focus();
    }

    function shortcut(key: string) {
        if (disabled || composing.current) return;
        if (ctrl) {
            send(String.fromCharCode(key.charCodeAt(0) - 64));
            setCtrl(false);
        } else if (key === 'Tab' && !direct) submit('\t');
        else if (key === 'Tab') send('\t');
        else if (key === 'Esc') send('\x1b');
        else {
            const application =
                terminal.current?.modes.applicationCursorKeysMode;
            send(`\x1b${application ? 'O' : '['}${arrows[key]}`);
        }
    }

    return (
        <div className="mobile-input">
            {warning && <div role="alert">{warning}</div>}
            <div
                className="mobile-keys"
                role="group"
                aria-label="终端快捷键"
                onMouseDown={(event) => event.preventDefault()}
            >
                <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={ctrl}
                    onClick={() => setCtrl(!ctrl)}
                >
                    Ctrl
                </button>
                {(ctrl ? controls : keys).map((key) => (
                    <button
                        type="button"
                        key={key}
                        disabled={disabled}
                        aria-label={ctrl ? `Ctrl+${key}` : key}
                        onClick={() => shortcut(key)}
                    >
                        {key}
                    </button>
                ))}
                <button
                    type="button"
                    onClick={toggleMode}
                    disabled={disabled}
                    aria-label={direct ? '切换到输入框' : '切换到终端直接输入'}
                >
                    {direct ? '输入框' : '直输'}
                </button>
            </div>
            <div className="mobile-command" hidden={direct}>
                <input
                    ref={editor}
                    type="text"
                    disabled={disabled}
                    aria-label="终端命令"
                    placeholder="输入命令，密码请用直输"
                    autoCapitalize="none"
                    autoCorrect="off"
                    autoComplete="off"
                    spellCheck={false}
                    enterKeyHint="send"
                    onCompositionStart={() => {
                        composing.current = true;
                    }}
                    onCompositionEnd={() => {
                        composing.current = false;
                    }}
                    onBlur={() => {
                        composing.current = false;
                    }}
                    onInput={() => setWarning('')}
                    onPaste={(event) => {
                        // Do not let a single-line input silently join commands.
                        const text = event.clipboardData.getData('text/plain');
                        if (/[\x00-\x1f\x7f]/.test(text)) {
                            event.preventDefault();
                            setWarning('请粘贴不含换行或控制字符的单行命令。');
                        }
                    }}
                    onKeyDown={(event) => {
                        if (
                            event.key !== 'Enter' ||
                            event.nativeEvent.isComposing ||
                            composing.current ||
                            event.keyCode === 229
                        )
                            return;
                        event.preventDefault();
                        if (!event.repeat) submit('\r');
                    }}
                />
                <button
                    className="primary"
                    type="button"
                    disabled={disabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => submit('\r')}
                >
                    发送
                </button>
            </div>
        </div>
    );
}
