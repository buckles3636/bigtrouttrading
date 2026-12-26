import { useEffect, useState } from 'react';
import { closingMoment } from '../schedule';
import { settings } from '../settings';

export function EndBanner() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);

  const end = Date.parse(settings.competition.end);
  if (now >= end)
    return (
      <div className="end-banner" role="status">
        <b>The competition has ended.</b>
        <span>It closed {closingMoment()}.</span>
      </div>
    );

  const format: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  };
  const local = new Date(end).toLocaleString('en-US', format);
  const there = new Date(end).toLocaleString('en-US', {
    ...format,
    timeZone: settings.competition.timezone,
  });
  const minutes = Math.ceil((end - now) / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const left = days
    ? `${days}d ${hours}h left`
    : hours
      ? `${hours}h ${minutes % 60}m left`
      : `${minutes}m left`;
  return (
    <div className="end-banner" role="status">
      <b>Competition ends {closingMoment()}</b>
      <span>
        {local !== there && `${local} your time · `}
        {left}
      </span>
    </div>
  );
}
