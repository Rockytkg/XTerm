"""Verify unavailable timestamps and continued use through Python's FTP client."""
import ftplib
import sys

with ftplib.FTP() as ftp:
    ftp.connect('127.0.0.1', int(sys.argv[1]), timeout=10)
    ftp.login()
    try:
        ftp.sendcmd('MDTM out-of-range')
    except ftplib.error_perm as error:
        assert str(error) == '550 Modification time is out of range', str(error)
    else:
        raise AssertionError('MDTM must reject an unrepresentable timestamp')
    assert ftp.sendcmd('NOOP').startswith('200 ')
    assert ftp.sendcmd('MDTM epoch') == '213 19700101000000'
    assert ftp.sendcmd('MDTM before-epoch') == '213 19691231235959'

    lines = []
    ftp.retrlines('LIST', lines.append)
    assert len(lines) == 3, lines
    assert any(line.endswith('--- -- --:-- out-of-range') for line in lines), lines
    assert any(line.endswith('Jan 01 1970 epoch') for line in lines), lines
    assert any(line.endswith('Dec 31 1969 before-epoch') for line in lines), lines

    entries = dict(ftp.mlsd())
    assert len(entries) == 3, entries
    assert 'modify' not in entries['out-of-range'], entries
    assert entries['epoch']['modify'] == '19700101000000', entries
    assert entries['before-epoch']['modify'] == '19691231235959', entries
    for name, expected in [('out-of-range', None), ('epoch', '19700101000000'), ('before-epoch', '19691231235959')]:
        response = ftp.sendcmd('MLST ' + name)
        assert 'type=file;size=0;' in response, response
        if expected is None:
            assert 'modify=' not in response, response
        else:
            assert 'modify=' + expected + ';' in response, response
