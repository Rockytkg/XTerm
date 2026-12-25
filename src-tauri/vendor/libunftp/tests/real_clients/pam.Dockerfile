FROM rust:1.92-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends libpam0g-dev python3 && rm -rf /var/lib/apt/lists/*
# All accounts and passwords are disposable and exist only inside this image.
RUN for name in pamtest pamexpired pamlocked pamchange; do useradd --create-home "$name" && echo "$name:disposable-test-password" | chpasswd; done \
    && chage -E 1 pamexpired && usermod -L pamlocked && chage -d 0 pamchange \
    && printf 'auth required pam_unix.so\naccount required pam_unix.so\n' > /etc/pam.d/unftp-test \
    && printf 'auth required pam_exec.so /bin/sleep 1\nauth required pam_permit.so\naccount required pam_permit.so\n' > /etc/pam.d/unftp-slow
WORKDIR /work
ENV UNFTP_PAM_SERVICE=unftp-test UNFTP_PAM_USERNAME=pamtest UNFTP_PAM_PASSWORD=disposable-test-password \
    UNFTP_PAM_EXPIRED_USERNAME=pamexpired UNFTP_PAM_LOCKED_USERNAME=pamlocked UNFTP_PAM_CHANGE_USERNAME=pamchange \
    UNFTP_PAM_SLOW_SERVICE=unftp-slow
