import { BookOpen, Folder, Sparkles } from 'lucide-react';
import brandMark from '../../desktop/brand.svg';

const prompts = [
  [
    Folder,
    'Explore a project',
    'Understand code, plan a change',
    'Help me understand this project.',
    '请帮我梳理这个项目的结构、核心流程和入口。',
  ],
  [
    BookOpen,
    'Work with documents',
    'Find answers grounded in sources',
    'Help me analyze the documents I attach.',
    '请分析我附上的文档，整理要点并标注出处。',
  ],
  [
    Sparkles,
    'Start with a question',
    'Think through something together',
    'Help me think through an idea.',
    '请帮我梳理一个想法，先问我几个关键问题。',
  ],
] as const;

export function ChatWelcome({
  zh,
  t,
  configured,
  configure,
  insert,
}: {
  zh: boolean;
  t: (key: string) => string;
  configured: boolean;
  configure: () => void;
  insert: (text: string) => void;
}) {
  return (
    <section className="welcome">
      <div className="welcome-icon">
        <img src={brandMark} width="48" height="48" alt="" />
      </div>
      <div className="eyebrow">{t('A LITTLE SPACE FOR BIG IDEAS')}</div>
      <h1>{t('welcome')}</h1>
      <p>{t('welcomeSub')}</p>
      <div className="suggestions">
        {prompts.map(([Icon, title, subtitle, en, cn]) => (
          <button key={title} onClick={() => insert(zh ? cn : en)}>
            <Icon size={19} />
            <strong>{t(title)}</strong>
            <span>{t(subtitle)}</span>
          </button>
        ))}
      </div>
      {!configured && (
        <button className="primary" onClick={configure}>
          {t('noModel')}
        </button>
      )}
    </section>
  );
}
