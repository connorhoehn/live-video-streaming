import { useParams } from 'react-router';
import { HlsWatch } from '../HlsWatch';

export function ChannelHls() {
  const { arn } = useParams();
  return <HlsWatch defaultArn={arn ? decodeURIComponent(arn) : undefined} />;
}
