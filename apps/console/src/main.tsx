import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root') ?? document.body).render(
  // 本地开发时 strict mode 会让副作用执行两次，方便及早发现问题。
  <App />,
);
