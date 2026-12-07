import { lazy, Suspense, type ComponentProps } from 'react';
const Renderer = lazy(() => import('./Markdown').then(({ Markdown }) => ({ default: Markdown })));
export function Markdown(props: ComponentProps<typeof Renderer>) {
  return (
    <Suspense fallback={<div className="markdown-pending">{props.text}</div>}>
      <Renderer {...props} />
    </Suspense>
  );
}
