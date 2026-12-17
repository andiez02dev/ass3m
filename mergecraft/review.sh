# Keep the review evidence checks in step with reviewPhase in the tracker plugin.
review_evidence() {
  python3 -I - "$@" <<'PY'
import os
import re
import stat
import subprocess
import sys

def evidence(root, require_clear_findings):
    flow = os.path.join(root, '.flow')
    directory = os.open(flow, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        rounds = (name for name in os.listdir(directory) if re.fullmatch(r'review-r[1-9][0-9]*\.md', name))
        latest = max(rounds, key=lambda name: (len(name), name), default='review.md')
        fd = os.open(latest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, 'rb') as report:
        if not stat.S_ISREG(os.fstat(report.fileno()).st_mode):
            return 'unverified'
        data = report.read(16385)
    truncated = len(data) > 16384
    if truncated:
        data = data[:16384].rpartition(b'\n')[0]
    lines = re.sub(r'\r\n?|[\u2028\u2029]', '\n', data.decode('utf-8', 'replace'))
    header = re.split(r'^ {0,3}##(?:[ \t]|$)|^Blocking findings:[ \t]*$', lines, maxsplit=1, flags=re.M)[0]
    # JavaScript trim() whitespace, excluding line terminators already handled above.
    space = r'[\t\v\f \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]'
    verdicts = re.findall(rf'^Verdict:{space}*(.*?){space}*$', header, re.M)
    shas = re.findall(rf'^Reviewed SHA:{space}*(.*?){space}*$', header, re.M)
    if verdicts == ['CHANGES']:
        return 'changes'
    if verdicts != ['PASS']:
        return 'unverified'
    try:
        return verify_pass(root, shas, lines, truncated, require_clear_findings)
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return 'invalid-pass'

def verify_pass(root, shas, lines, truncated, require_clear_findings):
    if len(shas) != 1:
        return 'invalid-pass'
    reviewed = shas[0].lower()
    if not re.fullmatch(r'(?:[a-f0-9]{40}|[a-f0-9]{64})', reviewed):
        return 'invalid-pass'
    output = subprocess.check_output(
        ['git', 'rev-parse', '--show-toplevel', '--revs-only', 'HEAD^{commit}', reviewed + '^{commit}'],
        cwd=root, stderr=subprocess.DEVNULL, timeout=2)
    revs = os.fsdecode(output).rstrip('\n').split('\n')
    if len(revs) != 3 or not os.path.samefile(revs[0], root) or revs[2] != reviewed:
        return 'invalid-pass'
    if revs[1] != reviewed:
        return 'outdated'
    if require_clear_findings:
        sections = re.split(r'^(Blocking findings:|Optional suggestions:|Checks:|Limitations:)[ \t]*$',
                            lines, flags=re.M)
        findings = [body.strip().lower() for heading, body in zip(sections[1::2], sections[2::2])
                    if heading == 'Blocking findings:']
        if truncated or findings != ['- none']:
            return 'findings'
    return 'pass'

try:
    print(evidence(os.path.realpath(sys.argv[1]), sys.argv[2:] == ['--require-clear-findings']))
except (OSError, UnicodeError, subprocess.SubprocessError):
    print('unverified')
PY
}
