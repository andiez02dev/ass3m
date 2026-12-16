# Keep the review evidence checks in step with reviewPhase in the tracker plugin.
review_evidence() {
  python3 -I - "$1" <<'PY'
import os
import re
import stat
import subprocess
import sys

def evidence(root):
    flow = os.path.join(root, '.flow')
    if os.path.realpath(flow) != flow:
        return 'unverified'
    fd = os.open(os.path.join(flow, 'review.md'), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as report:
        if not stat.S_ISREG(os.fstat(report.fileno()).st_mode):
            return 'unverified'
        data = report.read(16385)
    if len(data) > 16384:
        data = data[:16384].rpartition(b'\n')[0]
    lines = re.sub(r'\r\n?|[\u2028\u2029]', '\n', data.decode('utf-8', 'replace'))
    header = re.split(r'^## |^Blocking findings:[ \t]*$', lines, maxsplit=1, flags=re.M)[0]
    # JavaScript trim() whitespace, excluding line terminators already handled above.
    space = r'[\t\v\f \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]'
    verdicts = re.findall(rf'^Verdict:{space}*(.*?){space}*$', header, re.M)
    shas = re.findall(rf'^Reviewed SHA:{space}*(.*?){space}*$', header, re.M)
    if verdicts != ['PASS'] or len(shas) != 1:
        return 'unverified'
    reviewed = shas[0].lower()
    if not re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})', reviewed):
        return 'unverified'
    output = subprocess.check_output(
        ['git', 'rev-parse', '--show-toplevel', '--revs-only', 'HEAD^{commit}', reviewed + '^{commit}'],
        cwd=root, stderr=subprocess.DEVNULL, timeout=2)
    revs = os.fsdecode(output).rstrip('\n').split('\n')
    if len(revs) != 3 or not os.path.samefile(revs[0], root) or revs[2] != reviewed:
        return 'unverified'
    return 'pass' if revs[1] == reviewed else 'outdated'

try:
    print(evidence(os.path.realpath(sys.argv[1])))
except (OSError, UnicodeError, subprocess.SubprocessError):
    print('unverified')
PY
}
