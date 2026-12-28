package org.endls;

import jakarta.ws.rs.core.MultivaluedHashMap;
import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.Response;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordFormFactory;
import org.keycloak.events.EventType;
import org.keycloak.forms.login.LoginFormsProvider;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.UserCredentialModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.KeycloakModelUtils;
import org.keycloak.policy.PasswordPolicyManagerProvider;
import org.keycloak.policy.PolicyError;
import org.keycloak.userprofile.UserProfile;
import org.keycloak.userprofile.UserProfileContext;
import org.keycloak.userprofile.UserProfileProvider;
import org.keycloak.userprofile.ValidationException;

public final class SignInOrRegisterFactory extends UsernamePasswordFormFactory {
    @Override
    public String getId() {
        return "endls-sign-in-or-register";
    }

    @Override
    public String getDisplayType() {
        return "Endls sign in or register";
    }

    @Override
    public Authenticator create(KeycloakSession session) {
        return new SignInOrRegister(session);
    }

    private static final class SignInOrRegister extends UsernamePasswordForm {
        SignInOrRegister(KeycloakSession session) {
            super(session);
        }

        @Override
        protected Response challenge(AuthenticationFlowContext context, MultivaluedMap<String, String> data) {
            context.form().setAttribute(LoginFormsProvider.REGISTRATION_DISABLED, true);
            return super.challenge(context, data);
        }

        @Override
        protected Response challenge(AuthenticationFlowContext context, String error, String field) {
            context.form().setAttribute(LoginFormsProvider.REGISTRATION_DISABLED, true);
            return super.challenge(context, error, field);
        }

        @Override
        protected boolean validateForm(AuthenticationFlowContext context, MultivaluedMap<String, String> data) {
            var realm = context.getRealm();
            var session = context.getSession();
            String username = data.getFirst("username");
            String password = data.getFirst("password");
            if (!realm.isRegistrationAllowed() || realm.isRegistrationEmailAsUsername()
                    || realm.isVerifyEmail() || context.getUser() != null
                    || username == null || username.isBlank() || password == null || password.isBlank()) {
                return super.validateForm(context, data);
            }
            username = username.trim();
            if (KeycloakModelUtils.findUserByNameOrEmail(session, realm, username) != null) {
                return super.validateForm(context, data);
            }

            var attributes = new MultivaluedHashMap<String, String>();
            attributes.putSingle(UserModel.USERNAME, username);
            UserProfile profile = session.getProvider(UserProfileProvider.class)
                    .create(UserProfileContext.REGISTRATION, attributes);
            try {
                profile.validate();
            } catch (ValidationException error) {
                var first = error.getErrors().getFirst();
                return formError(context, attributes, first.getMessage(), first.getMessageParameters());
            }

            PolicyError policy = session.getProvider(PasswordPolicyManagerProvider.class).validate(username, password);
            if (policy != null) {
                return formError(context, attributes, policy.getMessage(), policy.getParameters());
            }

            UserModel user = profile.create();
            if (!user.credentialManager().updateCredential(UserCredentialModel.password(password))) {
                throw new IllegalStateException("Could not save credentials for the new Endls account");
            }
            user.setEnabled(true);
            context.getEvent().clone().event(EventType.REGISTER).user(user).success();
            context.setUser(user);
            context.getEvent().user(user);
            return true;
        }

        private boolean formError(AuthenticationFlowContext context, MultivaluedMap<String, String> data,
                                  String message, Object... parameters) {
            context.challenge(context.form()
                    .setAttribute(LoginFormsProvider.REGISTRATION_DISABLED, true)
                    .setFormData(data)
                    .setError(message, parameters)
                    .createLoginUsernamePassword());
            return false;
        }
    }
}
