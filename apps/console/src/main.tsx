import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root') ?? document.body).render(
  // 本地开发时 strict mode 会让副作用执行两次，方便及早发现问题。
  <App />,
);

// 告诉 index.html 里的兜底脚本：应用起来了。它会在脚本没加载出来时自动重新加载并显示提示。
(window as unknown as { __MSHIELD_BOOTED__?: boolean }).__MSHIELD_BOOTED__ = true;
try {
  sessionStorage.removeItem('mshield-boot-retries');
} catch {
  // 用不了 sessionStorage 就不管了。
}
