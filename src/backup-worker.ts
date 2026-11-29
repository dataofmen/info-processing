/**
 * 자동 백업을 따로 띄운 프로세스에서 돌린다(backup.ts의 dailyBackupIsolated가 실행).
 * 잠금은 부른 쪽(serve의 단계)이 쥐고 있으므로 여기서는 잡지 않는다. 결과는 stdout에 JSON 한 줄.
 */
import { dailyBackup } from './backup.ts';

try {
  const { out, removed, warnings } = dailyBackup();
  process.stdout.write(JSON.stringify({ out, removed, warnings }));
} catch (e: any) {
  console.error(String(e?.message || e));
  process.exitCode = 1;
}
