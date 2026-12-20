import { useEffect, useRef } from 'react';
import { basicSetup, EditorView } from 'codemirror';
import { Compartment, EditorState } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { syntaxHighlighting } from '@codemirror/language';
import { indentWithTab } from '@codemirror/commands';
import { subscribeTheme } from '../../../apps/ui/theme';
import { language } from './languages';
import { syntax } from './syntax';

interface Props {
    id: string;
    name: string;
    text: string;
    size: number;
    revision: number;
    active: boolean;
    readOnly: boolean;
    onChange: (text: string) => void;
    onSave: () => void;
    onView: (id: string, view: EditorView | null) => void;
}

const chinesePhrases = {
    Find: '查找',
    Replace: '替换为',
    next: '下一处',
    previous: '上一处',
    all: '全部匹配',
    'match case': '区分大小写',
    regexp: '正则表达式',
    'by word': '全字匹配',
    replace: '替换',
    'replace all': '全部替换',
    close: '关闭搜索',
    'Go to line': '跳转到行',
    go: '跳转',
    'Fold line': '折叠此行',
    'Unfold line': '展开此行',
    'to line': '到行',
    'folded code': '已折叠代码',
    unfold: '展开',
    'No diagnostics': '没有诊断信息',
    'current match': '当前匹配',
    'on line': '位于行',
    'replaced $ matches': '已替换 $ 处匹配',
    'replaced match on line $': '已替换第 $ 行的匹配',
};

// Each tab keeps its own mounted editor, including selection and undo history.
export function TextEditor(props: Props) {
    const container = useRef<HTMLDivElement>(null);
    const view = useRef<EditorView | null>(null);
    const editable = useRef(new Compartment());
    const nameConfiguration = useRef(new Compartment());
    const current = useRef(props);
    current.current = props;

    useEffect(() => {
        if (!container.current) return;
        const initial = current.current;
        const lineBreak = initial.text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
        const instance = new EditorView({
            parent: container.current,
            state: EditorState.create({
                doc: initial.text,
                extensions: [
                    basicSetup,
                    syntaxHighlighting(syntax),
                    EditorView.lineWrapping,
                    EditorState.lineSeparator.of(lineBreak),
                    EditorState.phrases.of(chinesePhrases),
                    nameConfiguration.current.of([
                        language(initial.name, initial.size),
                        EditorView.contentAttributes.of({
                            'aria-label': `编辑 ${initial.name}`,
                            'aria-multiline': 'true',
                            spellcheck: 'false',
                        }),
                    ]),
                    editable.current.of([
                        EditorState.readOnly.of(initial.readOnly),
                        EditorView.editable.of(!initial.readOnly),
                    ]),
                    keymap.of([
                        {
                            key: 'Mod-s',
                            run: () => {
                                if (!current.current.readOnly)
                                    current.current.onSave();
                                return true;
                            },
                        },
                        indentWithTab,
                    ]),
                    EditorView.updateListener.of((update) => {
                        if (update.docChanged && !current.current.readOnly) {
                            current.current.onChange(update.state.sliceDoc());
                        }
                    }),
                ],
            }),
        });
        view.current = instance;
        const unsubscribe = subscribeTheme(() => instance.requestMeasure());
        initial.onView(initial.id, instance);
        return () => {
            unsubscribe();
            initial.onView(initial.id, null);
            view.current = null;
            instance.destroy();
        };
    }, [props.id, props.revision]);

    useEffect(() => {
        view.current?.dispatch({
            effects: editable.current.reconfigure([
                EditorState.readOnly.of(props.readOnly),
                EditorView.editable.of(!props.readOnly),
            ]),
        });
    }, [props.readOnly, props.revision]);

    useEffect(() => {
        view.current?.dispatch({
            effects: nameConfiguration.current.reconfigure([
                language(props.name, props.size),
                EditorView.contentAttributes.of({
                    'aria-label': `编辑 ${props.name}`,
                    'aria-multiline': 'true',
                    spellcheck: 'false',
                }),
            ]),
        });
    }, [props.name, props.size, props.revision]);

    useEffect(() => {
        if (props.active) view.current?.requestMeasure();
    }, [props.active]);

    const plainText = /\.txt$/i.test(props.name);
    return (
        <div
            ref={container}
            className={
                plainText ? 'code-editor plain-text-editor' : 'code-editor'
            }
        />
    );
}
