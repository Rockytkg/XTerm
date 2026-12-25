"""Exercise real PAM policy through Python's FTP and FTPS clients."""
import ftplib
import io
import os
import ssl
import sys

username = os.environ['UNFTP_PAM_USERNAME']
password = os.environ['UNFTP_PAM_PASSWORD']
port = int(sys.argv[1])
use_tls = sys.argv[2] == 'tls'
payload = b'real FTP client interoperability\n'


def connect():
    ftp = ftplib.FTP_TLS(context=ssl._create_unverified_context()) if use_tls else ftplib.FTP()
    ftp.connect('127.0.0.1', port, timeout=10)
    return ftp


for user, secret in [
    (username, password + '-wrong'),
    ('unftp-nonexistent-test-user', password),
    (os.environ['UNFTP_PAM_EXPIRED_USERNAME'], password),
    (os.environ['UNFTP_PAM_LOCKED_USERNAME'], password),
    (os.environ['UNFTP_PAM_CHANGE_USERNAME'], password),
]:
    with connect() as ftp:
        try:
            ftp.login(user, secret)
        except ftplib.error_perm as error:
            assert str(error).startswith('530 '), str(error)
        else:
            raise AssertionError('PAM accepted a denied login for ' + user)
        assert ftp.sendcmd('NOOP').startswith('200 ')
        try:
            ftp.retrbinary('RETR payload', lambda _: None)
        except ftplib.error_perm as error:
            assert str(error).startswith('530 '), str(error)
        else:
            raise AssertionError('Unauthenticated transfer succeeded')
        # A successful retry on the same control connection must create a fresh
        # PAM transaction and discard the rejected principal's session state.
        assert ftp.login(username, password).startswith('230 ')
        if use_tls:
            ftp.prot_p()
        received = bytearray()
        assert ftp.retrbinary('RETR payload', received.extend).startswith('226 ')
        assert received == payload, received
        assert ftp.sendcmd('NOOP').startswith('200 ')

with connect() as ftp:
    assert ftp.login(username, password).startswith('230 ')
    if use_tls:
        ftp.prot_p()
    assert 'payload' in ftp.nlst()
    assert ftp.storbinary('STOR uploaded', io.BytesIO(payload)).startswith('226 ')
    received = bytearray()
    assert ftp.retrbinary('RETR uploaded', received.extend).startswith('226 ')
    assert received == payload, received

print(('FTPS' if use_tls else 'FTP') + ': PAM policy, retry, listing, upload and download passed')
