import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { useSession } from '../../api/queries';

/**
 * 已经登录的人打开登录、注册、找回密码页时，直接送回总览。
 * 返回会话查询，页面可以据此在「还不知道登没登录」的时候先显示加载态，免得表单一闪而过又跳走。
 */
export function useLeaveIfLoggedIn() {
  const session = useSession();
  const navigate = useNavigate();

  useEffect(() => {
    if (session.data) navigate('/', { replace: true });
  }, [session.data, navigate]);

  return session;
}
