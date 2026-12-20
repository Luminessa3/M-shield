import { Spin } from 'antd';
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { ApiError } from '../api/client';
import { useSession, type SessionDto } from '../api/queries';

const SessionContext = createContext<SessionDto | null>(null);

/** 当前登录的用户和账号。只在登录后的页面里用。 */
export function useSessionValue(): SessionDto {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useSessionValue 只能在登录后的页面里使用');
  return session;
}

/** 没登录就送去登录页；已登录则把会话放进上下文。 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const session = useSession();
  const navigate = useNavigate();

  useEffect(() => {
    if (session.error instanceof ApiError && session.error.status === 401) {
      navigate('/login', { replace: true });
    }
  }, [session.error, navigate]);

  if (session.isPending) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh' }}>
        <Spin tip="正在确认登录状态…" />
      </div>
    );
  }
  if (!session.data) return null;
  return <SessionContext.Provider value={session.data}>{children}</SessionContext.Provider>;
}
