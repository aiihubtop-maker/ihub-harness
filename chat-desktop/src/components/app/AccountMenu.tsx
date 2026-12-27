import { LogOut, UserRound } from 'lucide-react';
import type { AuthUser } from '@/lib/types';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export interface AccountMenuProps {
  user: AuthUser | null;
  onLogout: () => void;
}

/**
 * 账号菜单（懒加载）。
 *
 * Radix DropdownMenu 会带入 menu/collection/focus-scope 等弹层依赖，
 * 单独成 chunk 后不进入首屏包。
 */
export function AccountMenu({ user, onLogout }: AccountMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="账号菜单">
          <UserRound />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-xs text-muted-foreground">
          {user?.name || user?.email || user?.user_id || '已登录用户'}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void onLogout()}>
          <LogOut /> 退出登录
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default AccountMenu;
