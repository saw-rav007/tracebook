import Link from 'next/link';
import { linkClass, titleClass } from '@/components/viewer-ui';

export default function NotFound() {
  return (
    <div className="space-y-4">
      <h1 className={titleClass}>Page not found</h1>
      <p className="text-muted">The requested page or decision could not be found.</p>
      <Link prefetch={false} href="/decisions" className={linkClass}>Browse decisions</Link>
    </div>
  );
}
