import { useState, type ComponentProps } from 'react';
import { Eye, EyeOff } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Button } from './button';
import { Input } from './input';

export function PasswordInput({ className, confirmation, ...props }: Omit<ComponentProps<'input'>, 'type'> & { confirmation?: boolean }) {
  const [visible, setVisible] = useState(false);
  const label = `${visible ? 'Hide' : 'Show'} ${confirmation ? 'password confirmation' : 'password'}`;

  return (
    <div className="relative">
      <Input {...props} type={visible ? 'text' : 'password'} className={cn('h-11 pr-12', className)} />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="absolute inset-y-0 right-0 size-11 text-muted-foreground"
        disabled={props.disabled}
        aria-label={label}
        aria-controls={props.id}
        title={label}
        onClick={() => setVisible(!visible)}
      >
        {visible ? <EyeOff /> : <Eye />}
      </Button>
    </div>
  );
}
